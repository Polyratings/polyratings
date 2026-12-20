import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        alias: {
            "@backend": fileURLToPath(new URL("./src", import.meta.url)),
        },
    },
    test: {
        dir: "./src",
        environment: "node",
    },
});
