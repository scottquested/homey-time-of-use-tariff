'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.status();
  },
  async getDevices({ homey }) {
    return homey.app.priceDevices();
  },
  async postCheck({ homey }) {
    await homey.app.check();
    return homey.app.status();
  },
};
