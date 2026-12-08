import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 'threads' (worker_threads) instead of default 'forks' — child_process
    // IPC fork is unreliable in this environment; worker_threads work fine.
    pool: 'threads',
  },
});
