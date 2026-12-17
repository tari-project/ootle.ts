//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { InvalidArgumentError } from "../errors";

/**
 * A parsed workspace key string into an object with name and optional offset.
 *
 * Examples:
 *   "bucket"   -> { name: "bucket", offset: null }
 *   "bucket.0" -> { name: "bucket", offset: 0 }
 */
export interface ParsedWorkspaceKey {
  name: string;
  offset: number | null;
}

/** Maximum workspace tuple offset accepted by `wasm32` `WorkspaceOffsetId.offset` (`usize::MAX`). */
const MAX_WORKSPACE_OFFSET = 0xffff_ffff;

/**
 * Parses a workspace key string, supporting dot-notation offsets.
 *
 * @example
 *   parseWorkspaceStringKey("bucket")   // { name: "bucket", offset: null }
 *   parseWorkspaceStringKey("bucket.0") // { name: "bucket", offset: 0 }
 *   parseWorkspaceStringKey("bucket.1") // { name: "bucket", offset: 1 }
 *
 * @throws {InvalidArgumentError} if the key contains more than one dot, if the variable
 *   name before the dot is empty, or if the suffix after the dot is empty / non-numeric /
 *   negative / exceeds `u32::MAX` (`wasm32` `usize::MAX`).
 */
export function parseWorkspaceStringKey(key: string): ParsedWorkspaceKey {
  const parts = key.split(".");
  if (parts.length > 2) {
    throw new InvalidArgumentError("Invalid workspace key format. Only one dot is allowed.");
  }
  const name = parts[0];
  if (name.length === 0) {
    throw new InvalidArgumentError("Invalid workspace key format. Workspace variable name cannot be empty.");
  }
  if (parts[1] === undefined) {
    return { name, offset: null };
  }
  if (!/^(0|[1-9]\d*)$/.test(parts[1])) {
    throw new InvalidArgumentError(`Invalid workspace key offset: "${parts[1]}"`);
  }
  const offset = Number(parts[1]);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_WORKSPACE_OFFSET) {
    throw new InvalidArgumentError(`Invalid workspace key offset: "${parts[1]}"`);
  }
  return { name, offset };
}
