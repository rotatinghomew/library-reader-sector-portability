import {createHmac, hkdfSync} from 'node:crypto';

// 每个被批准的身份范围（sector）一把独立派生子密钥。
// 同一 sector 内同一街道居民得到稳定且一致的成对标识；
// 不同 sector 的标签由互不相干的密钥产生，任何应用都无法由自己持有的标识推知其他范围的标识。
export function sectorKey(masterKey, sector) {
  const derived = hkdfSync('sha256', masterKey, 'reader-sector-portability', `sector:${sector}`, 32);
  return Buffer.from(derived);
}

export function pairwiseSubject(masterKey, sector, person) {
  const key = sectorKey(masterKey, sector);
  return createHmac('sha256', key).update(`person:${person}`).digest('base64url');
}
