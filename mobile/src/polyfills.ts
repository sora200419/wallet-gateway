// Must be the first import of the app entry (index.ts): ES imports are hoisted, so a call written inside
// index.ts would run only after every other imported module was already evaluated.
//
// Sets global.crypto to react-native-quick-crypto (native). @noble/@scure (used by viem) take randomness from
// globalThis.crypto.getRandomValues, so generating a mnemonic needs this; Hermes has no Web Crypto of its own.
// Note: @scure/bip39's mnemonicToSeed runs PBKDF2 in JavaScript and does not use this; making it fast is
// phase 1 work (call quick-crypto's pbkdf2 directly and check it against the same test vectors).
import { install } from "react-native-quick-crypto";

install();
