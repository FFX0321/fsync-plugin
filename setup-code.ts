export function parseSetupCode(code: string): {serverUrl: string; token: string} {
  const { fsync, url, token } = JSON.parse(code);
  if (fsync !== 1 || typeof url !== "string" || typeof token !== "string" ||
      !/^[\x21-\x7e]{32,}$/.test(token)) throw new Error("Invalid setup code");
  const server = new URL(url);
  const local = server.protocol === "http:" && ["localhost", "127.0.0.1"].includes(server.hostname);
  if ((!local && server.protocol !== "https:") || server.origin !== url) {
    throw new Error("Invalid server address");
  }
  return {serverUrl: url, token};
}
