import { Transform, type Readable } from "node:stream";

/** Claude's SDK drains its transport independently of the app's query iterator. */
export function makeClaudeStdoutBackpressure() {
  const waiting = new Set<() => void>();
  let blockedOffers = 0;
  let blockedSince: number | undefined;

  return {
    get blockedSince() {
      return blockedSince;
    },
    hold(now: number) {
      if (blockedOffers === 0) blockedSince = now;
      blockedOffers += 1;
    },
    release() {
      blockedOffers -= 1;
      if (blockedOffers !== 0) return;
      blockedSince = undefined;
      for (const resume of waiting) {
        waiting.delete(resume);
        resume();
      }
    },
    gate(stdout: Readable) {
      let resume: (() => void) | undefined;
      const output = new Transform({
        // A blocked transform retains one native chunk, and pipe backpressures
        // the source when the writable high-water mark is reached.
        writableHighWaterMark: 1,
        transform(chunk, _encoding, callback) {
          if (blockedOffers === 0) {
            callback(null, chunk);
            return;
          }
          resume = () => {
            resume = undefined;
            callback(null, chunk);
          };
          waiting.add(resume);
        },
        destroy(error, callback) {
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
