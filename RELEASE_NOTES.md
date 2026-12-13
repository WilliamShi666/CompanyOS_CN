Safer attachment retries and storage transitions

### Fixed
- Retrying a prompt attachment upload now keeps the original file on S3-compatible storage. If a retry finds an existing upload, the client checks that its contents match the selected file before completing it.

### Improved
- Operators can pause file uploads and other storage changes while moving between storage providers. Reads stay available while writes drain.
