import { createCalendarHandler } from "./calendar.mjs";

Deno.serve(createCalendarHandler(Deno.env.toObject()));
