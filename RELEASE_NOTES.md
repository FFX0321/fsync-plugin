## FSync 0.5.8

- Recheck changed paths instead of opening every file on each automatic sync. Manual sync and periodic full scans still verify the entire sync scope.
- Transfer up to four small files concurrently on desktop and two on mobile. Files of 8 MiB or more transfer individually. Backups and local installs remain serialized.
- Read paginated changes from FSync Server 0.2.0 after the initial manifest. If history is incomplete or inconsistent, rebuild the index from a full manifest.
