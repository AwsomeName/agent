const fs = require('fs');
const {
  createFileMutationPlatformAdapters,
} = require('../../src/file-mutation-platform-adapter');

const [, , helperPath, root, cutStage, markerPath] = process.argv;

async function writeMarker(value) {
  const handle = await fs.promises.open(markerPath, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function main() {
  const adapters = await createFileMutationPlatformAdapters({
    platform: 'darwin',
    helperPath,
    probeDirectory: root,
  });
  const operationID = '019d1f5b-e771-7fe2-8588-000000000001';
  const staging = await adapters.createFileAdapter.createStaging({
    parent_path: root,
    operation_id: operationID,
    mode: 0o600,
  });
  await staging.handle.writeFile('crash-content');
  await staging.handle.sync();
  await staging.handle.close();
  const target = `${root}/target.txt`;
  const metadata = {
    operation_id: operationID,
    staging_path: staging.path,
    parent_path: staging.parent_path,
    target_path: target,
    device: staging.owner.device,
    inode: staging.owner.inode,
  };
  await writeMarker(metadata);
  if (cutStage === 'before_publish') process.kill(process.pid, 'SIGKILL');
  await adapters.createFileAdapter.publishNoReplace(staging, target);
  await writeMarker(metadata);
  if (cutStage === 'after_publish') process.kill(process.pid, 'SIGKILL');
}

main().then(
  () => process.exit(0),
  error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exit(2);
  }
);
