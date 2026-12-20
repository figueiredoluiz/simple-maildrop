import assert from "node:assert/strict";
import { createRequire } from "node:module";
import Maildrop, { Maildrop as namedMaildrop } from "simple-maildrop";
import { Maildrop as compatibilityMaildrop } from "simple-maildrop/compat";

const require = createRequire(import.meta.url);
assert.equal(Maildrop, namedMaildrop);
assert.equal(require("simple-maildrop").Maildrop, Maildrop);
assert.equal(require("simple-maildrop/compat").Maildrop, compatibilityMaildrop);

const client = Maildrop({
  fetch: () =>
    Promise.resolve(new Response("\uFEFF" + JSON.stringify({ data: { ping: "modern" } }))),
});
assert.deepEqual(await client.ping(), { ping: "modern" });
console.log(process.version + " packed modern consumer passed");
