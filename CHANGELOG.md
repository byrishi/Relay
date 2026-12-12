# Changelog

All notable changes to Relay are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- The first device to join through your link or QR connects straight away, with no Allow click. The host sees a short "Not who you expected?" notice with a Block button. Any further device still needs an Allow.
- The device that scans a QR code or opens a link no longer shows the host's "connect the other device" screen. It shows "Connecting…" instead.
- A device that joins as soon as the page loads now gets STUN servers, not an empty list.
- If two devices are in a room but no direct link opens within 12 seconds, both say so and suggest a likely cause.
- Password-protected rooms can now be joined from a link or QR code (the Unlock button did nothing when the code arrived in the link).
- Reloading or switching back to a discarded tab puts you back in your room instead of dropping you out.
- The host of an empty room that reloads is the host again.
- File names from the other device are cleaned: control characters, right-to-left overrides, zero-width characters and path tricks are removed before display or save.
- A direct link that fails to open is retried with longer waits (6, 9, then 15 seconds) instead of giving up at the same point each time.
- A data channel that is already open when it is attached now counts as connected.
- Nearby probing pauses while a device is joining, and a device that arrives by link skips nearby discovery, so test connections don't compete with the real one.
- Signaling: ghost devices drop out in about 22 seconds instead of 50 (ping 10 s, timeout 12 s), and the per-address new-connection limit is 240 a minute so shared networks aren't locked out.


- Nearby devices: a device is now listed only after a direct test connection to it succeeds, which is only possible on the same local network. Before, anything behind the same public internet address was listed, so on mobile data and shared networks strangers' devices appeared. The list also no longer shows your own other tab, and a device that has left is dropped straight away.
- Signaling: password checks and password changes no longer block the server while they run, and `create_room`, `join_room` and `set_room_password` are limited per connection.
- Signaling: "nearby devices" now groups IPv6 devices on the same network correctly (compressed addresses such as `2001:db8::1` were split at the wrong place), and a full group no longer leaves a half-registered device behind.
- Signaling: a device that disconnects while its password is being checked can no longer end up in the room, and the wrong-code limit allows more attempts so a shared mobile-network address isn't locked out by a few typos.
- Server: shutting down closes open connections, so a deploy no longer waits ten seconds and exits with an error.
- In-chat app: transfer rows update in place, so Cancel, Save and Add to chat respond reliably while a transfer is running.
- In-chat app: the error shown for oversized inline files no longer points to a tool the hosted connector doesn't have.

### Added
- `sendAgain` in the session hook re-sends a sent file or folder to the same devices; `sendFiles` takes a `to` list.
- The hook exposes `rejoining`, so a client can hold off creating a room while a saved one is being rejoined.
- A dropped connection reconnects at once when the network returns or the tab wakes.

- `mcp/` in-chat app: `open_relay` opens Relay inside the chat in MCP Apps hosts (Claude, ChatGPT, VS Code). Files move both ways between the chat and a phone; `relay-mcp-http` serves it as a hosted connector.
- `/api/turn` is readable cross-origin, so embedded clients (an MCP App frame has origin `null`) get TURN servers too.
- `mcp/`: an MCP server and a `relay-send` CLI. An AI agent or a terminal can send files from the computer straight to a phone or any browser, using the same transfer engine and protocol as the web app. Tools: `send_files`, `transfer_status`, `stop_sharing`.

## [2.0.0]

### Changed

- This repository now contains the open-source core of Relay: the transfer engine, the signaling server, the session hook and a plain reference client. The hosted app's interface and content are maintained separately.
- Licensed under the Apache License 2.0, with a NOTICE file that asks for credit. Earlier versions remain available under MIT.

### Included

- Peer-to-peer transfer over WebRTC with end-to-end encryption, device approval, a safety number, resume, folder transfer and saving straight to disk in Chrome and Edge.
- A signaling server with rate limits, an optional room password, nearby-device discovery and short-lived TURN credentials.
