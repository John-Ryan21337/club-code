package com.clubcode.remote;

import org.junit.Test;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public final class SessionOperationTest {
    @Test
    public void blocksOverlappingPairReconnectAndForgetOperations() {
        SessionOperation operation = new SessionOperation();
        int pairing = operation.begin();

        assertTrue(operation.isPending());
        assertTrue(operation.accepts(pairing));
        assertThrows(IllegalStateException.class, operation::begin);

        operation.finish(pairing);
        assertFalse(operation.isPending());

        int forget = operation.begin();
        assertFalse(operation.accepts(pairing));
        operation.finish(pairing);
        assertTrue(operation.accepts(forget));
        operation.finish(forget);
        assertFalse(operation.accepts(forget));
    }

    @Test
    public void ignoresLatePairAndCleanupCallbacksAfterActivityDestruction() {
        SessionOperation operation = new SessionOperation();
        int current = operation.begin();

        operation.close();

        assertFalse(operation.accepts(current));
        assertFalse(operation.isPending());
        assertThrows(IllegalStateException.class, operation::begin);
    }
}
