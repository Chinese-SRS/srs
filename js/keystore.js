// keystore.js - the CryptoKey, repo settings and PAT in IDB `meta` (A3: the key is a non-extractable CryptoKey,
// stored by structured clone). API:
//   saveKeystore(store, {key?, repo?: {owner, repo}, pat?})   only the fields given are written
//   loadKeystore(store) -> {key, repo, pat}                   null where absent
//   isConfigured(ks) -> boolean
//   forget(store)                                             clears key, repo and pat (review data stays)
export async function saveKeystore(store, { key, repo, pat } = {}) {
  if (key !== undefined) await store.setMeta('key', key);
  if (repo !== undefined) await store.setMeta('repo', { owner: repo.owner, repo: repo.repo });
  if (pat !== undefined) await store.setMeta('pat', pat);
}

export async function loadKeystore(store) {
  const [key, repo, pat] = await Promise.all([store.getMeta('key'), store.getMeta('repo'), store.getMeta('pat')]);
  return { key, repo, pat };
}

export const isConfigured = (ks) => !!(ks && ks.key && ks.pat && ks.repo && ks.repo.owner && ks.repo.repo);

export async function forget(store) {
  for (const k of ['key', 'repo', 'pat']) await store.setMeta(k, null);
}
