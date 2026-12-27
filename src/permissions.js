'use strict';
const { permissions } = require('./sdk-compat.json');
const { revokeLaunch } = require('./launch');
const { validAppId } = require('./package');

function validPermissionChange(appId, key, granted) {
  return validAppId(appId) && typeof key === 'string' && Object.hasOwn(permissions, key) &&
    typeof granted === 'boolean';
}

// Direct Set edits remain available to host fixtures (e.g. testing an
// explicit close after consent is lost). Only trusted changes via the Host
// emulate a VM safe point and release the associated resources.
class SessionPermissions extends Set {
  constructor(host, declared) {
    super(declared);
    this.host = host;
    this.declared = Object.freeze([...declared]);
  }
  delete(key) {
    if (!super.delete(key)) return false;
    revokeLaunch(this.host, key);
    return true;
  }
  clear() {
    for (const key of this) this.delete(key);
  }
}

module.exports = { SessionPermissions, validPermissionChange };
