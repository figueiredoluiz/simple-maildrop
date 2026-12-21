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
const pingData = { ping: "hello" };
const pingBody = JSON.stringify({ data: pingData });
const identityEncodings = [
  ["/identity-empty", ""],
  ["/identity-case", "Identity"],
  ["/identity-list", "identity, , IDENTITY"],
];
const routes = new Map([
  ["/success", { body: pingBody }],
  ["/bom", { body: byteOrderMark + pingBody }],
  [
    "/graphql-error",
    { body: JSON.stringify({ errors: [{ message: "fixture error" }], data: null }) },
  ],
  ["/bad-json", { body: "invalid JSON" }],
  [
    "/redirect",
    { status: 307, headers: { location: "/success" }, body: "redirect body", leaveOpen: true },
  ],
  [
    "/large-error",
    { status: 502, body: byteOrderMark + "x".repeat(maxErrorBodyBytes + 1024), leaveOpen: true },
  ],
  ["/large-success", { body: Buffer.alloc(maxResponseBytes + 1, "x") }],
  ["/compressed", { headers: { "content-encoding": "gzip" } }],
  ["/mixed-encoding", { headers: { "content-encoding": "identity, gzip" }, body: pingBody }],
  ["/stall", { body: '{"data":', leaveOpen: true }],
  ["/close", { headers: { "content-length": 64 }, body: "{", closeEarly: true }],
  ...identityEncodings.map(([path, encoding]) => [
    path,
    { headers: { "content-encoding": encoding }, body: pingBody },
  ]),
]);

function sendFixtureResponse(request, response) {
  const {
    status = 200,
    headers,
    body,
    leaveOpen,
    closeEarly,
  } = routes.get(request.url) || {
    status: 404,
  };
  response.writeHead(status, headers);
  if (closeEarly) {
    response.write(body, () => {
      request.socket.destroy();
    });
  } else if (leaveOpen) {
    response.write(body);
  } else {
    response.end(body);
  }
}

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
      sendFixtureResponse(request, response);
    });
  }
);

server.on("connection", (socket) => {
  sockets.add(socket);
  socket.once("close", () => {
    sockets.delete(socket);
  });
});
server.on("clientError", (_error, socket) => {
  socket.destroy();
});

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

function expectedError(ErrorClass, message, check) {
  return (error) => {
    assert(error instanceof ErrorClass, String(error));
    if (message) assert(message.test(error.message), error.message);
    if (check) check(error);
  };
}

const successfulPaths = ["/bom", ...identityEncodings.map(([path]) => path)];
const errorCases = [
  [
    "/graphql-error",
    MaildropApiError,
    /fixture error/,
    (error) => {
      assert.strictEqual(error.data, null);
    },
  ],
  [
    "/bad-json",
    MaildropResponseError,
    /invalid JSON/,
    (error) => {
      assert(error.cause instanceof SyntaxError);
    },
  ],
  [
    "/redirect",
    MaildropHttpError,
    undefined,
    (error) => {
      assert.strictEqual(error.status, 307);
      assert.strictEqual(requests.filter((request) => request.path === "/success").length, 1);
    },
  ],
  [
    "/large-error",
    MaildropHttpError,
    undefined,
    (error) => {
      assert.strictEqual(error.status, 502);
      assert.strictEqual(
        error.body,
        "x".repeat(maxErrorBodyBytes - Buffer.byteLength(byteOrderMark))
      );
    },
  ],
  ["/large-success", MaildropResponseError, /exceeded 8388608 bytes/],
  ["/compressed", MaildropResponseError, /identity encoding/],
  ["/mixed-encoding", MaildropResponseError, /identity encoding/],
  ["/stall", MaildropTimeoutError, /timed out/],
  ["/close", MaildropResponseError, /closed before reaching EOF/],
];

function verifyResponses(client) {
  const successful = successfulPaths.reduce(
    (pending, path) =>
      pending.then(() =>
        client(path)
          .ping()
          .then((result) => {
            assert.deepStrictEqual(result, pingData, path);
          })
      ),
    Promise.resolve()
  );
  return errorCases.reduce(
    (pending, [path, ErrorClass, message, check]) =>
      pending.then(() =>
        rejectWith(client(path).ping(), expectedError(ErrorClass, message, check))
      ),
    successful
  );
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
      assert.deepStrictEqual(result, pingData);
      assert.strictEqual(requests[0].method, "POST");
      assert.deepStrictEqual(requests[0].body.variables, { message: "hello" });
      assert(/query Ping/.test(requests[0].body.query));
      return rejectWith(client("/success").getMailbox({ mailbox: "" }), expectedError(TypeError));
    })
    .then(() => {
      assert.strictEqual(requests.length, 1);
      return verifyResponses(client);
    });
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
      sockets.forEach((socket) => {
        socket.destroy();
      });
      server.close();
    });
});
