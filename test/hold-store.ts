/**
 * Test helper, not a test file: opens a real write transaction on a store and parks inside it,
 * so another process sees genuine SQLite contention instead of a simulated lock.
 * Spawned as `node --experimental-strip-types test/hold-store.ts <db path> <vault|usage>`.
 */
import { UsageStore, Vault } from '../src/store.ts';

const path = process.argv[2];
const park = () => new Promise<void>(resolve => setTimeout(resolve, 60_000));

if (process.argv[3] === 'vault') {
  await new Vault(path!).update(async () => {
    process.stdout.write('held\n');
    await park();
  });
} else {
  await new UsageStore(path!).update(async () => {
    process.stdout.write('held\n');
    await park();
  });
}
