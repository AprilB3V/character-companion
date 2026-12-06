// Node runs t.after hooks in registration order. Stop dependants before their servers and files.
export function createTestCleanup(t) {
    const callbacks = [];
    t.after(async () => {
        const errors = [];
        for (const cleanup of callbacks.reverse()) {
            try {
                await cleanup();
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length) throw new AggregateError(errors, 'Test resource cleanup failed', { cause: errors[0] });
    });
    return cleanup => callbacks.push(cleanup);
}
