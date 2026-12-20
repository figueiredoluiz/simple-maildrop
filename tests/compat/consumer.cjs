"use strict";

const assert = require("assert");
const fs = require("fs");
const https = require("https");
const {
  Maildrop,
  MaildropApiError,
  MaildropHttpError,
  MaildropResponseError,
  MaildropTimeoutError,
} = require("simple-maildrop/compat");

const cert = fs.readFileSync("cert.pem");
const key = fs.readFileSync("key.pem");
const maxResponseBytes = 8 * 1024 * 1024;
const maxErrorBodyBytes = 64 * 1024;
const byteOrderMark = "\uFEFF";
const timeout = 1000;
const requests = [];
const sockets = new Set();

const server = https.createServer(
  { cert, key, secureProtocol: "TLSv1_2_method" },
  (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ path: request.url, body: JSON.parse(body), method: request.method });
      switch (request.url) {
        case "/success":
          response.end(JSON.stringify({ data: { ping: "hello" } }));
          break;
        case "/bom":
          response.end(byteOrderMark + JSON.stringify({ data: { ping: "hello" } }));
          break;
        case "/graphql-error":
          response.end(JSON.stringify({ errors: [{ message: "fixture error" }], data: null }));
          break;
        case "/bad-json":
          response.end("invalid JSON");
          break;
        case "/redirect":
          response.writeHead(307, { location: "/success" });
          response.write("redirect body");
          break;
        case "/large-error":
          response.writeHead(502);
          response.write(byteOrderMark + "x".repeat(maxErrorBodyBytes + 1024));
          break;
        case "/large-success":
          response.end(Buffer.alloc(maxResponseBytes + 1, "x"));
          break;
        case "/compressed":
          response.writeHead(200, { "content-encoding": "gzip" });
          response.end();
          break;
        case "/stall":
          response.write('{"data":');
          break;
        case "/close":
          response.writeHead(200, { "content-length": 64 });
          response.write("{", () => request.socket.destroy());
          break;
        default:
          response.writeHead(404);
          response.end();
      }
    });
  }
);

server.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
});
server.on("clientError", (error, socket) => socket.destroy());

function rejectWith(promise, check) {
  return promise.then(
    () => {
      throw new Error("Expected Maildrop to reject the request");
    },
    (error) => {
      check(error);
    }
  );
}

function expectedError(ErrorClass, message) {
  return (error) => {
    assert(error instanceof ErrorClass, String(error));
    if (message) assert(message.test(error.message), error.message);
  };
}

function verify(base) {
  const client = (route) => Maildrop({ endpoint: base + route, timeout });
  assert.throws(() => Maildrop({ endpoint: "http://127.0.0.1" }), /must be an HTTPS URL/);
  assert.throws(() => Maildrop({ endpoint: "https://user@127.0.0.1" }), /without credentials/);
  assert.throws(() => Maildrop({ timeout: 0 }), /positive finite number/);
  return rejectWith(client("/success").ping(), expectedError(Error, /self.signed|certificate/i))
    .then(() => {
      assert.strictEqual(requests.length, 0, "untrusted TLS connection reached HTTP");
      https.globalAgent.options.ca = cert;
      return client("/success").ping({ message: "hello" });
    })
    .then((result) => {
      assert.deepStrictEqual(result, { ping: "hello" });
      assert.strictEqual(requests[0].method, "POST");
      assert.deepStrictEqual(requests[0].body.variables, { message: "hello" });
      assert(/query Ping/.test(requests[0].body.query));
      return rejectWith(client("/success").getMailbox({ mailbox: "" }), expectedError(TypeError));
    })
    .then(() => {
      assert.strictEqual(requests.length, 1);
      return rejectWith(client("/graphql-error").ping(), (error) => {
        expectedError(MaildropApiError, /fixture error/)(error);
        assert.strictEqual(error.data, null);
      });
    })
    .then(() => client("/bom").ping())
    .then((result) => assert.deepStrictEqual(result, { ping: "hello" }))
    .then(() =>
      rejectWith(client("/bad-json").ping(), (error) => {
        expectedError(MaildropResponseError, /invalid JSON/)(error);
        assert(error.cause instanceof SyntaxError);
      })
    )
    .then(() =>
      rejectWith(client("/redirect").ping(), (error) => {
        expectedError(MaildropHttpError)(error);
        assert.strictEqual(error.status, 307);
        assert.strictEqual(requests.filter((request) => request.path === "/success").length, 1);
      })
    )
    .then(() =>
      rejectWith(client("/large-error").ping(), (error) => {
        expectedError(MaildropHttpError)(error);
        assert.strictEqual(error.status, 502);
        assert.strictEqual(
          error.body,
          "x".repeat(maxErrorBodyBytes - Buffer.byteLength(byteOrderMark))
        );
      })
    )
    .then(() =>
      rejectWith(
        client("/large-success").ping(),
        expectedError(MaildropResponseError, /exceeded 8388608 bytes/)
      )
    )
    .then(() =>
      rejectWith(
        client("/compressed").ping(),
        expectedError(MaildropResponseError, /identity encoding/)
      )
    )
    .then(() =>
      rejectWith(client("/stall").ping(), expectedError(MaildropTimeoutError, /timed out/))
    )
    .then(() =>
      rejectWith(
        client("/close").ping(),
        expectedError(MaildropResponseError, /closed before reaching EOF/)
      )
    );
}

server.listen(0, "127.0.0.1", () => {
  const base = "https://127.0.0.1:" + server.address().port;
  Promise.resolve()
    .then(() => verify(base))
    .then(
      () => {
        console.log(process.version + " packed consumer passed");
      },
      (error) => {
        console.error(error.stack);
        process.exitCode = 1;
      }
    )
    .then(() => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    });
});
