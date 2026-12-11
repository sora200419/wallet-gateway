// Scaffold smoke test: viem and @scure/bip39 load under jest-expo and derive the standard Ethereum path.
// Vectors are public test data: the anvil / Hardhat default mnemonic (never fund it on a real chain) and the
// BIP39 "abandon ... about" vector.
import { validateMnemonic } from "@scure/bip39";
import { english, generateMnemonic, mnemonicToAccount } from "viem/accounts";

const ANVIL_MNEMONIC = "test test test test test test test test test test test junk";

describe("key derivation (m/44'/60'/0'/0/i)", () => {
  it("derives anvil's account #0 and #1 from the anvil mnemonic", () => {
    expect(mnemonicToAccount(ANVIL_MNEMONIC).address).toBe("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    expect(mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 }).address).toBe(
      "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    );
  });

  it("accepts a valid checksum and refuses a bad one or an unknown word", () => {
    expect(validateMnemonic(`${"abandon ".repeat(11)}about`, english)).toBe(true);
    expect(validateMnemonic(`${"abandon ".repeat(11)}abandon`, english)).toBe(false);
    expect(validateMnemonic(ANVIL_MNEMONIC.replace("junk", "notaword"), english)).toBe(false);
  });

  it("generates a 12-word mnemonic that passes its own checksum", () => {
    const mnemonic = generateMnemonic(english);
    expect(mnemonic.split(" ")).toHaveLength(12);
    expect(validateMnemonic(mnemonic, english)).toBe(true);
  });
});
