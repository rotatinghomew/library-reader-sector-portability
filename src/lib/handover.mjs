import {randomToken, nowSeconds} from './util.mjs';
import {httpError} from './http.mjs';

// 移交交易状态机：
//   pending ──authorize──▶ authorized ──claim──▶ delivering ──markDelivered──▶ delivered ──complete──▶ completed
//      │                       │                        │（旧应用取数失败可回退 authorized）
//      └──────── withdraw ─────┴──────── withdraw ──────┘   （交付之后不可撤回）
//
// 中介只保存一次办理所必需的最小记录，不提供任何“给我旧账号对应的新账号”式查询；
// 办理完成后只留收据，不留可再次拉取的数据快照。
export class HandoverStore {
  #transactions = new Map();
  #codes = new Map(); // 一次性领取码 → transactionId
  #grants = new Map(); // 一次性交付授权 → transactionId
  #idempotency = new Map(); // `${clientId}:${key}` → {transactionId, response}

  create({operationRef, initiator, other, person, categories}) {
    if (this.#transactions.has(operationRef)) {
      throw httpError(409, 'duplicate_operation', '该办理编号已存在');
    }
    const transaction = {
      operation_ref: operationRef,
      person, // 街道身份内部编号，仅中介可见，绝不出现在任何应用响应里
      state: 'pending',
      created_at: nowSeconds(),
      sides: {
        old: {
          client_id: initiator.role === 'old' ? initiator.clientId : other.clientId,
          reader_sub: initiator.role === 'old' ? initiator.subject : other.subject,
          role: 'old',
        },
        new: {
          client_id: initiator.role === 'new' ? initiator.clientId : other.clientId,
          reader_sub: initiator.role === 'new' ? initiator.subject : other.subject,
          role: 'new',
        },
      },
      requested_categories: [...new Set(categories)].sort(),
      consent: {
        // 每次同意都记录类别快照与版本；类别变化会推进版本，claim 前必须核对最新版本。
        version: 0,
        old: null,
        new: null,
      },
      handover_code: null,
      delivery_grant: null,
      snapshot_ref: null,
      receipt: null,
      events: [{at: nowSeconds(), type: 'created', by: initiator.clientId}],
    };
    this.#transactions.set(operationRef, transaction);
    return transaction;
  }

  get(operationRef) {
    const transaction = this.#transactions.get(operationRef);
    if (!transaction) throw httpError(404, 'unknown_handover', '查无该次办理');
    return transaction;
  }

  #visible(transaction, clientId) {
    return transaction.sides.old.client_id === clientId || transaction.sides.new.client_id === clientId;
  }

  getForClient(operationRef, clientId) {
    const transaction = this.get(operationRef);
    // 不向无关方、也不向探测者透露办理是否存在。
    if (!this.#visible(transaction, clientId)) {
      throw httpError(404, 'unknown_handover', '查无该次办理');
    }
    return transaction;
  }

  rememberIdempotency(clientId, key, operationRef, response) {
    this.#idempotency.set(`${clientId}:${key}`, {transactionId: operationRef, response});
  }

  findIdempotency(clientId, key) {
    return this.#idempotency.get(`${clientId}:${key}`) ?? null;
  }

  authorize(operationRef, side, {clientId, subject, categories}) {
    const transaction = this.get(operationRef);
    const record = transaction.sides[side];
    if (record.client_id !== clientId) {
      throw httpError(403, 'not_a_party', '该应用不是本次办理的参与方');
    }
    if (['completed', 'withdrawn', 'delivered', 'delivering'].includes(transaction.state)) {
      throw httpError(409, `state_${transaction.state}`, '当前状态不允许再次确认同意');
    }
    // 同一次办理中应用侧用户切换：旧记录与新证明对不上，要求先重新核对本人证明。
    if (record.reader_sub && record.reader_sub !== subject) {
      throw httpError(410, 'subject_changed', '应用侧登录用户已切换，请用当前用户重新发起并核对本人证明');
    }
    const normalized = [...new Set(categories)].sort();
    const previous = transaction.consent[side];
    if (previous && JSON.stringify(previous.categories) !== JSON.stringify(normalized)) {
      // 实际同意的类别改变：推进同意版本，使此前生成的领取码失效。
      transaction.consent.version += 1;
      if (transaction.handover_code) {
        this.#codes.delete(transaction.handover_code.code);
        transaction.handover_code = null;
      }
      transaction.events.push({at: nowSeconds(), type: 'consent_changed', side});
    }
    transaction.consent[side] = {
      client_id: clientId,
      reader_sub: subject,
      categories: normalized,
      version: transaction.consent.version,
      at: nowSeconds(),
    };
    record.reader_sub = subject;
    if (transaction.state === 'pending') transaction.state = 'authorized';
    transaction.events.push({at: nowSeconds(), type: 'authorized', side, version: transaction.consent.version});
    return transaction;
  }

  issueCode(operationRef, side) {
    const transaction = this.get(operationRef);
    if (!['pending', 'authorized'].includes(transaction.state)) {
      throw httpError(409, `state_${transaction.state}`, '只有交付前可以生成领取码');
    }
    if (!transaction.consent.old || !transaction.consent.new) {
      throw httpError(409, 'consent_incomplete', '新旧两边都完成本人认证与同意后才能生成领取码');
    }
    if (transaction.sides[side].client_id !== transaction.consent[side].client_id) {
      throw httpError(403, 'not_a_party', '领取码只能由参与办理的应用生成');
    }
    const agreed = intersection(transaction.consent.old.categories, transaction.consent.new.categories);
    if (agreed.length === 0) {
      throw httpError(409, 'no_shared_category', '两边同意的交付类别没有交集');
    }
    if (transaction.handover_code && transaction.handover_code.version === transaction.consent.version) {
      return transaction; // 同一同意版本内重复请求直接复用，不轮换
    }
    if (transaction.handover_code) this.#codes.delete(transaction.handover_code.code);
    const code = randomToken(24);
    transaction.handover_code = {code, version: transaction.consent.version, at: nowSeconds(), expires_at: nowSeconds() + 600};
    this.#codes.set(code, operationRef);
    transaction.events.push({at: nowSeconds(), type: 'code_issued', by: side});
    return transaction;
  }

  // 接任方凭读者在新应用出示的一次性领取码接手；接手前同时核对两边本人证明与同意版本。
  claim({code, clientId, subject, registry}) {
    const operationRef = this.#codes.get(code);
    if (!operationRef) throw httpError(404, 'invalid_code', '领取码无效或已使用');
    const transaction = this.get(operationRef);
    if (transaction.state !== 'authorized') {
      throw httpError(409, `state_${transaction.state}`, '当前状态不能接手');
    }
    const holder = transaction.handover_code;
    if (!holder || holder.code !== code || holder.version !== transaction.consent.version) {
      this.#codes.delete(code);
      throw httpError(410, 'consent_stale', '同意内容已变化，请重新确认交付范围');
    }
    if (holder.expires_at < nowSeconds()) {
      this.#codes.delete(code);
      throw httpError(410, 'code_expired', '领取码已过期，请重新生成');
    }
    const newSide = transaction.sides.new;
    if (newSide.client_id !== clientId) {
      throw httpError(403, 'not_receiver', '只有登记的接任方可以接手');
    }
    const receiver = registry.get(clientId);
    if (!receiver.can_receive) throw httpError(403, 'receiver_not_qualified', '接任方接收资格未确认');
    if (newSide.reader_sub !== subject) {
      throw httpError(410, 'subject_changed', '新应用侧用户与办理时不一致，请重新核对本人证明');
    }
    const agreed = intersection(transaction.consent.old.categories, transaction.consent.new.categories);
    const permitted = agreed.filter((category) => receiver.categories.includes(category));
    if (permitted.length === 0) {
      throw httpError(403, 'category_not_qualified', '接任方不具备任何已同意类别的接收资格');
    }
    // 领取码一次性：消费即作废，不能成为可重复查询的对照入口。
    this.#codes.delete(code);
    transaction.handover_code = null;
    const grant = randomToken(32);
    transaction.delivery_grant = {
      grant,
      categories: permitted,
      version: transaction.consent.version,
      at: nowSeconds(),
      expires_at: nowSeconds() + 300,
      used: false,
    };
    this.#grants.set(grant, operationRef);
    transaction.state = 'delivering';
    transaction.events.push({at: nowSeconds(), type: 'claimed', by: clientId, categories: permitted});
    return {transaction, grant, categories: permitted};
  }

  // 旧应用取数失败时回退到已同意状态，并换发一次性授权，允许接任方凭原幂等键重试。
  rollbackDelivery(operationRef, reason) {
    const transaction = this.get(operationRef);
    if (transaction.state !== 'delivering') return transaction;
    if (transaction.delivery_grant) {
      this.#grants.delete(transaction.delivery_grant.grant);
      transaction.delivery_grant = null;
    }
    transaction.state = 'authorized';
    transaction.events.push({at: nowSeconds(), type: 'delivery_rolled_back', reason});
    return transaction;
  }

  // 中介凭一次性授权向旧应用取数：只有接任方身份与接收资格都已确认后才会走到这里。
  consumeGrant(grant) {
    const operationRef = this.#grants.get(grant);
    if (!operationRef) throw httpError(404, 'invalid_grant', '交付授权无效');
    const transaction = this.get(operationRef);
    const record = transaction.delivery_grant;
    if (!record || record.grant !== grant || record.used) {
      this.#grants.delete(grant);
      throw httpError(410, 'grant_consumed', '交付授权已使用，不能重复读取旧应用数据');
    }
    if (record.expires_at < nowSeconds()) {
      this.#grants.delete(grant);
      throw httpError(410, 'grant_expired', '交付授权已过期');
    }
    record.used = true;
    this.#grants.delete(grant);
    return {transaction, categories: record.categories};
  }

  markDelivered(operationRef, snapshotRef) {
    const transaction = this.get(operationRef);
    if (transaction.state !== 'delivering') throw httpError(409, `state_${transaction.state}`, '当前状态不能登记交付');
    transaction.state = 'delivered';
    transaction.snapshot_ref = snapshotRef;
    transaction.events.push({at: nowSeconds(), type: 'delivered'});
    return transaction;
  }

  complete(operationRef, clientId, deliveryRef) {
    const transaction = this.getForClient(operationRef, clientId);
    if (transaction.sides.new.client_id !== clientId) {
      throw httpError(403, 'not_receiver', '只有接任方能确认接收');
    }
    if (transaction.state === 'completed') {
      return {transaction, repeated: true}; // 响应丢失后的幂等恢复
    }
    if (transaction.state !== 'delivered') {
      throw httpError(409, `state_${transaction.state}`, '资料尚未交付，不能确认接收');
    }
    transaction.state = 'completed';
    transaction.receipt = {
      operation_ref: operationRef,
      delivery_ref: deliveryRef,
      categories: transaction.delivery_grant?.categories ?? [],
      at: nowSeconds(),
    };
    // 完成即清除取数痕迹：数据快照不留在中介，旧授权也全部作废。
    transaction.delivery_grant = null;
    transaction.snapshot_ref = null;
    transaction.events.push({at: nowSeconds(), type: 'completed', delivery_ref: deliveryRef});
    return {transaction, repeated: false};
  }

  withdraw(operationRef, clientId) {
    const transaction = this.getForClient(operationRef, clientId);
    if (transaction.sides.old.client_id !== clientId) {
      throw httpError(403, 'not_old_party', '只有旧应用侧可以撤回');
    }
    if (transaction.state === 'withdrawn') return {transaction, repeated: true};
    if (['delivered', 'completed'].includes(transaction.state)) {
      // 交付已被接任方确认/接收后，撤回不能掩盖已经发生的移交。
      throw httpError(409, `state_${transaction.state}`, '交付发生后不能撤回，已有收据可查');
    }
    if (transaction.handover_code) {
      this.#codes.delete(transaction.handover_code.code);
      transaction.handover_code = null;
    }
    if (transaction.delivery_grant) {
      this.#grants.delete(transaction.delivery_grant.grant);
      transaction.delivery_grant = null;
    }
    transaction.state = 'withdrawn';
    transaction.events.push({at: nowSeconds(), type: 'withdrawn', by: clientId});
    return {transaction, repeated: false};
  }

  // 给已认证本人的办理状态视图：双方都能查，但看不到对方应用里的身份标识。
  viewFor(transaction, clientId) {
    const side = transaction.sides.old.client_id === clientId ? 'old' : 'new';
    return {
      operation_ref: transaction.operation_ref,
      state: transaction.state,
      your_role: side,
      your_agreed_categories: transaction.consent[side]?.categories ?? [],
      receipt: transaction.receipt
        ? {
            operation_ref: transaction.receipt.operation_ref,
            delivery_ref: transaction.receipt.delivery_ref,
            categories: transaction.receipt.categories,
            at: transaction.receipt.at,
          }
        : null,
      events: transaction.events.map((event) => ({...event})),
    };
  }
}

function intersection(a, b) {
  return a.filter((value) => b.includes(value));
}
