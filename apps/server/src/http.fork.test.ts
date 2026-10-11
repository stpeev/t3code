import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { HTML_RENDER_SELECTION_SCRIPT } from "@t3tools/shared/htmlRender";
import { assetFileResponse } from "./http.ts";

const layerFileResponse = Layer.mergeAll(
  NodeHttpPlatform.layer,
  NodeServices.layer,
  NodeCrypto.layerDigest,
);

describe("HTML render assets", () => {
  it.effect("serve stored renders with the selection reporter, but download them unchanged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-html-render-asset-" });
      const filePath = path.join(directory, "thread-1-0000-html.html");
      const stored = "<!doctype html><html><head></head><body>Bergamo</body></html>";
      yield* fs.writeFileString(filePath, stored);

      const served = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: filePath, mimeType: "text/html" }),
      );
      expect(served.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(served.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      const body = yield* Effect.promise(() => served.text());
      expect(body).toContain(HTML_RENDER_SELECTION_SCRIPT);
      expect(body).toContain("<body>Bergamo</body>");

      const downloaded = HttpServerResponse.toWeb(
        yield* assetFileResponse({ path: filePath, download: true, fileName: "page.html" }),
      );
      expect(yield* Effect.promise(() => downloaded.text())).toBe(stored);
    }).pipe(Effect.provide(layerFileResponse)),
  );
});
