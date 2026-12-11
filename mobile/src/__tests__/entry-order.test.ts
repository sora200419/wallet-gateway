// The app entry must install quick-crypto's global.crypto before any other module loads: @noble/hashes (used
// by viem) reads globalThis.crypto once, when it is first imported, and generating a mnemonic then fails with
// "crypto.getRandomValues must be defined". Each mock records when it runs; the entry is then loaded.
const mockOrder: string[] = [];

jest.mock("react-native-quick-crypto", () => ({ install: () => mockOrder.push("install crypto") }));
jest.mock("../../App", () => {
  mockOrder.push("load App");
  return { __esModule: true, default: () => null };
});
jest.mock("expo", () => ({ registerRootComponent: () => mockOrder.push("register App") }));

it("index.ts installs crypto before loading the app", () => {
  // requireActual loads the real entry; the modules it imports still resolve to the mocks above.
  jest.requireActual("../../index");
  expect(mockOrder).toEqual(["install crypto", "load App", "register App"]);
});
