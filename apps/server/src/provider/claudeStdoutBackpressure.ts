import { Transform, type Readable } from "node:stream";

/** The pinned Claude SDK pumps stdout ahead of its public Query iterator. */
export function makeClaudeStdoutBackpressure() {
  const waiting = new Set<() => void>();
  let holds = 0;

  return {
    hold() {
      holds += 1;
    },
    release() {
      holds -= 1;
      if (holds !== 0) return;
      for (const resume of waiting) {
        waiting.delete(resume);
        resume();
      }
    },
    gate(stdout: Readable) {
      let resume: (() => void) | undefined;
      let scheduled: NodeJS.Immediate | undefined;
      const output = new Transform({
        // Retain one native chunk while the adapter processes a message.
        // Yield between chunks so an eager SDK reader cannot drain stdout
        // ahead of the adapter that applies journal pressure.
        writableHighWaterMark: 1,
        transform(chunk, _encoding, callback) {
          const forward = () => {
            scheduled = undefined;
            if (holds === 0) {
              callback(null, chunk);
              return;
            }
            resume = () => {
              resume = undefined;
              scheduled = setImmediate(forward);
            };
            waiting.add(resume);
          };
          scheduled = setImmediate(forward);
        },
        destroy(error, callback) {
          if (scheduled) clearImmediate(scheduled);
          if (resume) waiting.delete(resume);
          stdout.unpipe(output);
          stdout.off("error", onError);
          callback(error);
        },
      });
      const onError = (error: Error) => output.destroy(error);
      stdout.on("error", onError);
      return stdout.pipe(output);
    },
  };
}
