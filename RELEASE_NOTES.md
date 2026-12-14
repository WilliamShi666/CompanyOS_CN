Capture and config archives can use an S3-compatible store

- Capture can keep its files on an S3-compatible store that issues its own one-hour device keys. Each key reaches only that device's folder, and policy files stay read-only.
- Config archives can move to another store through settings, without a code change.
- Both stay off until an operator configures them.
