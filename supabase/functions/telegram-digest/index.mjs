import { createDigestHandler } from "./digest.mjs";

Deno.serve(createDigestHandler(Deno.env.toObject()));
