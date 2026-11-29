// 应用接入登记册：controller（运营主体）、sector（身份范围）、entry（公开入口）
// 是三条互相独立的事实。稳定标识只由 sector 决定，entry 改名不改标识；
// 而一个 sector 只允许绑定一个 controller，controller 更换必须启用新 sector。
export function buildRegistry(source, local) {
  const clients = new Map();
  for (const item of source.register) {
    const extra = local.clients[item.client_id] ?? {};
    clients.set(item.client_id, {
      client_id: item.client_id,
      controller: item.controller,
      sector: item.sector,
      entry: item.entry,
      secret: extra.secret,
      port: extra.port,
      can_export: extra.can_export ?? false,
      can_receive: extra.can_receive ?? false,
      categories: extra.categories ?? [],
    });
  }

  const sectors = new Map();
  for (const client of clients.values()) {
    const seen = sectors.get(client.sector);
    if (seen && seen.controller !== client.controller) {
      throw new Error(`sector ${client.sector} 同时绑定了不同运营主体，登记册无效`);
    }
    sectors.set(client.sector, {sector: client.sector, controller: client.controller});
  }

  // scope_changes 由应用接入管理方发布；这里只做可被代码依赖的不变量校验。
  for (const change of source.scope_changes ?? []) {
    const current = clients.get(change.client_id);
    if (!current) continue;
    if (change.controller === current.controller && change.sector !== current.sector) {
      throw new Error(`主体未变却更换 sector，会破坏 ${change.client_id} 的稳定标识`);
    }
    if (change.controller !== current.controller && change.sector === current.sector) {
      throw new Error(`主体变化必须使用独立 sector：${change.client_id}`);
    }
  }

  return {
    clients,
    get(clientId) {
      const client = clients.get(clientId);
      if (!client) throw new Error(`未登记的应用 ${clientId}`);
      return client;
    },
    has(clientId) {
      return clients.has(clientId);
    },
    list() {
      return [...clients.values()];
    },
  };
}
