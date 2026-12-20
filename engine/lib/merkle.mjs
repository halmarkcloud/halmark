// Merkle commitments.
//  dataRoot: over every raw call used for one (model, target) result
//  hunter root: OpenZeppelin StandardMerkleTree over (address, cumulativeAmount), as Verdicts.claim expects
import { StandardMerkleTree } from '@openzeppelin/merkle-tree';
import { keccak256, toUtf8Bytes, getAddress } from 'ethers';

export function dataTree(records) {
  const leaves = records
    .map(r => [r.runId, r.probeId, r.role, r.endpoint, keccak256(toUtf8Bytes(JSON.stringify({ text: r.text ?? null, error: r.error ?? null, ts: r.ts })))])
    .sort((a, b) => (a.join('|') < b.join('|') ? -1 : 1));
  if (!leaves.length) return null;
  return StandardMerkleTree.of(leaves, ['string', 'string', 'string', 'string', 'bytes32']);
}

/** points: Map(address → valid probes). pool: bigint (USDG base units). */
export function hunterTree(points, pool) {
  const entries = [...points.entries()].filter(([a]) => /^0x[0-9a-fA-F]{40}$/.test(a));
  const total = entries.reduce((s, [, p]) => s + BigInt(p), 0n);
  if (!total || !pool) return null;
  const values = entries.map(([a, p]) => [getAddress(a), ((pool * BigInt(p)) / total).toString()]);
  if (values.length === 1) values.push(['0x0000000000000000000000000000000000000000', '0']); // tree needs ≥2 leaves
  const tree = StandardMerkleTree.of(values, ['address', 'uint256']);
  const proofs = {};
  for (const [i, [addr, amount]] of tree.entries()) proofs[addr.toLowerCase()] = { amount, proof: tree.getProof(i) };
  return { root: tree.root, proofs };
}
