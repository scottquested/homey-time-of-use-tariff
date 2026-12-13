'use strict';

module.exports = {
  async getStatus({ homey }) {
    return homey.app.status();
  },
  async getDevices({ homey }) {
    return homey.app.priceDevices();
  },
  async getChargers({ homey }) {
    return homey.app.chargers();
  },
  async postCheck({ homey }) {
    await homey.app.check();
    return homey.app.status();
  },
};
