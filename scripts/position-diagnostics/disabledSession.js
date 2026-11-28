'use strict';

// Diagnostics starts player tracking directly. The normal account connection
// module and its platform-specific readers are excluded from this bundle.
module.exports = { scannerAvailableSync: () => false };
