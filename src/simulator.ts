import { Inject, Injectable } from "@nestjs/common";
import {
  Address,
  BaseError,
  createTestClient,
  erc20Abi,
  ExecutionRevertedError,
  getAddress,
  Hex,
  http,
  InsufficientFundsError,
  Log,
  publicActions,
  walletActions,
} from "viem";

import { describe } from "./common";
import { CONFIG, Config } from "./config";

/** An unsigned transaction as the gateway returns it: the wallet adds nonce and fees, and signs. */
export interface UnsignedTx {
  from: Address;
  to: Address;
  data: Hex;
}

export interface SimulationInput {
  owner: Address;
  transactions: UnsignedTx[];
  fromToken: Address;
  toToken: Address;
  fromAmount: bigint;
  toAmountMin: bigint;
}

export type SimulationResult =
  | { ok: true; blockNumber: bigint; paid: bigint; received: bigint }
  | { ok: false; reason: string };

/** keccak256("Transfer(address,address,uint256)"): ERC-20 and ERC-721 both use it. */
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * A failure of the transaction itself (it reverts, or the account cannot pay its gas), not of the node.
 * On anvil a reverting transaction from an impersonated account is mined with status "reverted" (the receipt
 * check in `execute` refuses it); the revert case here is for a node that refuses it at send instead (untested).
 */
function refusal(err: unknown): string | undefined {
  if (!(err instanceof BaseError)) return undefined;
  if (err.walk((e) => e instanceof InsufficientFundsError)) return "cannot pay for gas";
  if (err.walk((e) => e instanceof ExecutionRevertedError)) return "reverted";
  return undefined;
}

const fail = (reason: string): SimulationResult => ({ ok: false, reason });

/** Simulations waiting or running per instance; one more is refused at once (the caller answers 503). */
export const SIM_QUEUE_LIMIT = 10;

/** A simulation's snapshot, until it has been reverted and the impersonation stopped. */
interface Pending {
  owner: Address;
  snapshot: Hex;
  /** The latest block when the snapshot was taken: after a revert the node is back at exactly this block. */
  blockHash: Hex;
  reverted: boolean;
}

/**
 * Runs a swap's transactions on an anvil before they are returned to the user, and checks what they do to
 * the user's balances. Locally that anvil is the test chain; in production it would be an anvil fork of the
 * real chain. Steps: snapshot, impersonate the user (anvil sends as them without a key), send each
 * transaction, compare balances before and after, then revert to the snapshot so nothing stays.
 * Accepted only if: every transaction succeeds; the user pays exactly the quoted amount of the token sold;
 * receives at least the quoted minimum of the token bought; and no Transfer event moves any other ERC-20 or
 * ERC-721 out of the user's address (ERC-1155's TransferSingle / TransferBatch are not checked). ETH cannot leave other than as gas: the quote check requires `value` 0.
 */
@Injectable()
export class Simulator {
  private readonly client;
  /** The previous simulation, finished or not. Each new one starts after it. */
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  /**
   * A simulation whose clean-up failed (the node went away after the snapshot): its transactions may still be
   * on the anvil and the user still impersonated. It is cleaned up before the next simulation starts; until
   * that succeeds, every simulation fails (503) rather than run on top of that state.
   */
  private dirty?: Pending;

  constructor(@Inject(CONFIG) config: Config) {
    this.client = config.swap
      ? createTestClient({ mode: "anvil", transport: http(config.swap.simRpcUrl, { timeout: 5_000, retryCount: 0 }) })
          .extend(publicActions)
          .extend(walletActions)
      : undefined;
  }

  /**
   * One at a time: snapshot, revert and the mined blocks are global to the anvil, so two simulations at once
   * would count each other's transfers and undo each other's state.
   */
  run(input: SimulationInput): Promise<SimulationResult> {
    // Bounded: callers give up after 30 s, and a queue that only grows would make every later build wait
    // behind work nobody is waiting for.
    if (this.queued >= SIM_QUEUE_LIMIT) return Promise.reject(new Error(`simulation queue is full (${SIM_QUEUE_LIMIT})`));
    this.queued++;
    const result = this.tail.then(() => this.simulate(input)).finally(() => this.queued--);
    // The queue only waits for the previous run to settle; its outcome, success or error, goes to its own caller.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async simulate(input: SimulationInput): Promise<SimulationResult> {
    const client = this.client;
    if (!client) throw new Error("simulation is not configured");
    if (this.dirty) {
      // Throws while the node is still away: this simulation fails, and the next one tries again.
      await this.restore(this.dirty);
      this.dirty = undefined;
    }
    // Read before the snapshot: if this read fails, there is nothing to clean up yet. Nothing else mines on
    // this node meanwhile (simulations run one at a time, one node per instance); if something did, the hash
    // would not match after the revert and the check in `restore` fails closed.
    const { hash: blockHash } = await client.getBlock({ blockTag: "latest" });
    const pending: Pending = { owner: input.owner, snapshot: await client.snapshot(), blockHash, reverted: false };
    this.dirty = pending;
    let result: SimulationResult;
    try {
      await client.impersonateAccount({ address: input.owner });
      result = await this.execute(input);
    } catch (err) {
      await this.restore(pending).then(
        () => (this.dirty = undefined),
        (restoreError: unknown) =>
          console.error("simulation restore after a failure (tried again before the next one):", describe(restoreError)),
      );
      throw err;
    }
    await this.restore(pending);
    this.dirty = undefined;
    return result;
  }

  private async execute(input: SimulationInput): Promise<SimulationResult> {
    const client = this.client!;
    const before = await this.balances(input);
    const logs: Log[] = [];
    for (const [i, tx] of input.transactions.entries()) {
      const which = `transaction ${i + 1} of ${input.transactions.length}`;
      let hash: Hex;
      try {
        hash = await client.sendTransaction({ account: input.owner, to: tx.to, data: tx.data, value: 0n, chain: null });
      } catch (err) {
        const reason = refusal(err);
        if (reason) return fail(`${which} ${reason}`);
        throw err;
      }
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: 10_000, pollingInterval: 50 });
      if (receipt.status !== "success") return fail(`${which} reverted`);
      logs.push(...receipt.logs);
    }
    const after = await this.balances(input);

    const paid = before.from - after.from;
    const received = after.to - before.to;
    if (paid !== input.fromAmount) return fail(`it would take ${paid} of the token sold, not the quoted ${input.fromAmount}`);
    if (received < input.toAmountMin) return fail(`it would deliver ${received}, below the minimum ${input.toAmountMin}`);
    const taken = logs.find(
      (log) =>
        log.topics[0] === TRANSFER_TOPIC &&
        log.topics[1] !== undefined &&
        getAddress(`0x${log.topics[1].slice(26)}`) === input.owner &&
        getAddress(log.address) !== input.fromToken,
    );
    if (taken) return fail(`it would move another asset (${getAddress(taken.address)}) out of the account`);
    return { ok: true, blockNumber: before.blockNumber, paid, received };
  }

  /** Both balances at one block, so they belong together. */
  private async balances(input: SimulationInput) {
    const client = this.client!;
    const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
    const read = (token: Address) =>
      client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [input.owner], blockNumber });
    const [from, to] = await Promise.all([read(input.fromToken), read(input.toToken)]);
    return { blockNumber, from, to };
  }

  /**
   * Reverts to the snapshot, then stops impersonating. Each step is done once: anvil drops a snapshot when it
   * reverts to it, so a second revert of the same id answers false. That happens when an earlier revert ran
   * but its reply was lost (a timeout): then the node is already back at the snapshot's block, and that counts
   * as reverted. Any other false answer (an anvil restart, a block mined since) keeps every later simulation
   * failing until the gateway restarts: refusing is safer than simulating on a state we cannot vouch for.
   */
  private async restore(pending: Pending): Promise<void> {
    const client = this.client!;
    if (!pending.reverted) {
      const answer = (await client.request({ method: "evm_revert", params: [pending.snapshot] })) as unknown;
      if (answer !== true) {
        const { hash } = await client.getBlock({ blockTag: "latest" });
        if (hash !== pending.blockHash) throw new Error("anvil did not revert to the snapshot");
      }
      pending.reverted = true;
    }
    await client.stopImpersonatingAccount({ address: pending.owner });
  }
}
