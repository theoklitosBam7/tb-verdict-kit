// Fails every network request and reports it, so a test can prove that a command stays offline.
globalThis.fetch = async () => {
  process.stderr.write("fixture: network used\n");
  throw new Error("Network access is not allowed in this test.");
};
