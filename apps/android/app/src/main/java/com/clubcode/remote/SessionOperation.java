package com.clubcode.remote;

/** Tokens identify the only operation allowed to update the current activity. */
final class SessionOperation {
    private int generation;
    private boolean pending;
    private boolean closed;

    int begin() {
        if (pending || closed) {
            throw new IllegalStateException("Session operation unavailable");
        }
        pending = true;
        return ++generation;
    }

    boolean accepts(int token) {
        return !closed && pending && token == generation;
    }

    boolean isPending() {
        return pending;
    }

    void finish(int token) {
        if (accepts(token)) {
            pending = false;
        }
    }

    void close() {
        closed = true;
        pending = false;
    }
}
