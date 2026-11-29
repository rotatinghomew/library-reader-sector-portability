import {readFile} from 'node:fs/promises';
import {createBroker} from './broker/server.mjs';
import {createIdp} from './idp/server.mjs';
import {createReaderApp} from './app/reader-app.mjs';
import {generateIdpKeyPair} from './lib/proofs.mjs';

// 本地联调编排：一个进程内同时拉起中介、街道身份服务和三家阅读应用。
// data/login-proofs.json 里登记的公钥对应固定的联调 Ed25519 密钥对，
// 这里复用同一私钥，使新生成的回包与既有验签资料保持同一信任锚。
export async function startStack({silent = false} = {}) {
  const config = JSON.parse(await readFile(new URL('../config/local.json', import.meta.url), 'utf8'));
  const registrySource = JSON.parse(
    await readFile(new URL('../data/applications.json', import.meta.url), 'utf8'),
  );
  const proofSource = JSON.parse(
    await readFile(new URL('../data/login-proofs.json', import.meta.url), 'utf8'),
  );

  const idpKeyPair = generateIdpKeyPair();
  const brokerBase = `http://127.0.0.1:${config.broker.port}`;
  const idpBase = `http://127.0.0.1:${config.idp.port}`;

  const idp = createIdp({config: config.idp, keyPair: idpKeyPair, brokerBase});
  const trust = {...proofSource.trust, [config.idp.issuer]: idp.publicPem};

  const broker = await createBroker({config, registrySource, trust, idpBase});
  const apps = [];
  for (const client of broker.registry.list()) {
    const app = createReaderApp({client, brokerBase, idpBase});
    apps.push(app);
  }

  await idp.start();
  await broker.start();
  for (const app of apps) await app.start();

  if (!silent) {
    process.stdout.write(
      [
        '本地联调环境已启动：',
        `  身份中介   ${brokerBase}`,
        `  街道身份   ${idpBase}`,
        ...apps.map((app) => `  ${app.client.client_id.padEnd(12)} http://127.0.0.1:${app.client.port}  (${app.client.controller}/${app.client.sector})`),
        '',
      ].join('\n'),
    );
  }

  return {
    config,
    broker,
    idp,
    apps,
    bases: {
      broker: brokerBase,
      idp: idpBase,
      app: Object.fromEntries(apps.map((app) => [app.client.client_id, `http://127.0.0.1:${app.client.port}`])),
    },
    async stop() {
      for (const app of apps) app.stop();
      broker.stop();
      idp.stop();
    },
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const stack = await startStack();
  const shutdown = () => {
    stack.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
