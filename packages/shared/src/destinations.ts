import { z } from "zod";
import { lineText } from "./fields.js";

export const DestinationType = z.enum([
  "extension",
  "ring_group",
  "queue",
  "flow",
  "schedule",
  "voicemail",
  "external",
  "announce_hangup",
  "hangup",
  "park",
]);

export type DestinationType = z.infer<typeof DestinationType>;

/**
 * What a destination points at: a row id, an internal number or an external
 * phone number, depending on the type. Stored in a text column.
 */
export const DestinationIdSchema = lineText(128).nullable();

export const DestinationSchema = z.object({
  destType: DestinationType,
  destId: DestinationIdSchema,
});

export type Destination = z.infer<typeof DestinationSchema>;
