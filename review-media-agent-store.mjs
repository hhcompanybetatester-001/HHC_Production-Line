import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const states = new Set(['receiving', 'inspecting', 'commit_pending', 'committed', 'expired', 'deleting', 'deleted']);

function copy(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function valid(record) {
  return record && uuid.test(record.artifact_id ?? '') && states.has(record.state) &&
    Number.isSafeInteger(record.version) && record.version >= 1;
}

export async function createMediaAgentStore(dataDirectory) {
  if (typeof dataDirectory !== 'string' || dataDirectory.length < 3) throw new Error('media_data_directory_invalid');
  const registryDirectory = join(dataDirectory, 'registry');
  const mediaDirectory = join(dataDirectory, 'media');
  const temporaryDirectory = join(dataDirectory, 'temporary');
  await Promise.all([
    mkdir(registryDirectory, { recursive: true }),
    mkdir(mediaDirectory, { recursive: true }),
    mkdir(temporaryDirectory, { recursive: true }),
  ]);
  const records = new Map();
  for (const name of await readdir(registryDirectory)) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(await readFile(join(registryDirectory, name), 'utf8'));
      if (valid(record) && name === record.artifact_id + '.json') records.set(record.artifact_id, record);
    } catch {}
  }
  const locks = new Map();

  async function persist(record) {
    if (!valid(record)) throw new Error('media_registry_record_invalid');
    const target = join(registryDirectory, record.artifact_id + '.json');
    const temporary = target + '.' + process.pid + '.' + crypto.randomUUID() + '.tmp';
    await writeFile(temporary, JSON.stringify(record) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, target);
    records.set(record.artifact_id, record);
    return copy(record);
  }

  return {
    dataDirectory,
    registryDirectory,
    mediaDirectory,
    temporaryDirectory,
    mediaPath: artifactId => join(mediaDirectory, artifactId + '.mp4'),
    previewPath: artifactId => join(mediaDirectory, artifactId + '.preview.mp4'),
    posterPath: artifactId => join(mediaDirectory, artifactId + '.jpg'),
    temporaryPath: artifactId => join(temporaryDirectory, artifactId + '.part'),
    get: async artifactId => copy(records.get(artifactId)),
    list: async () => [...records.values()].map(copy),
    create: async record => {
      if (records.has(record.artifact_id)) throw new Error('media_registry_exists');
      return persist({ ...copy(record), version: 1 });
    },
    update: async (artifactId, patch) => {
      const current = records.get(artifactId);
      if (!current) throw new Error('media_registry_missing');
      return persist({ ...current, ...copy(patch), artifact_id: artifactId, version: current.version + 1 });
    },
    removeBytes: async artifactId => {
      await Promise.all(['.mp4', '.jpg', '.preview.mp4'].map(extension => rm(join(mediaDirectory, artifactId + extension), { force: true })));
    },
    removeTemporary: async artifactId => {
      for (const name of await readdir(temporaryDirectory)) {
        if (name === artifactId + '.part' || name.startsWith(artifactId + '.') && name.endsWith('.part')) {
          await rm(join(temporaryDirectory, name), { force: true });
        }
      }
    },
    exclusive: async (artifactId, operation) => {
      const previous = locks.get(artifactId) ?? Promise.resolve();
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const current = previous.then(() => gate);
      locks.set(artifactId, current);
      await previous;
      try { return await operation(); }
      finally {
        release();
        if (locks.get(artifactId) === current) locks.delete(artifactId);
      }
    },
  };
}
