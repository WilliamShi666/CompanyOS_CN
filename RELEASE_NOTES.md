Audit archives can continue in a second locked bucket

- Later audit archive weeks can be kept in a second locked bucket. Exports read both and fail clearly if either one is unavailable.
- Audit exports now check every archived week against its manifest.
- The second bucket stays off until an operator configures it.
