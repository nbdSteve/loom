'use strict'

const mode = process.env.LOOM_BODY_TEST_FAULT

if (mode === 'mineflayer-load') {
  const Module = require('node:module')
  const load = Module._load
  Module._load = function (request) {
    if (request === 'mineflayer') {
      Module._load = load
      throw new Error('/private/loom/mineflayer-load')
    }
    return load.apply(this, arguments)
  }
}

if (mode === 'client-callback' || mode === 'client-rejection') {
  const Module = require('node:module')
  const load = Module._load
  Module._load = function (request) {
    const loaded = load.apply(this, arguments)
    if (request !== 'mineflayer') return loaded
    Module._load = load
    const createBot = loaded.createBot
    loaded.createBot = function (...parameters) {
      const bot = createBot.apply(this, parameters)
      bot.on('connect', () => {
        const failure = new Error('CLIENT_CALLBACK_MARKER /private/loom/client-callback.js')
        if (mode === 'client-callback') throw failure
        Promise.reject(failure)
      })
      return bot
    }
    return loaded
  }
}

if (mode === 'control-listen' || mode === 'control-accept') {
  const net = require('node:net')
  const createServer = net.createServer
  net.createServer = function (...parameters) {
    net.createServer = createServer
    const server = createServer.apply(this, parameters)
    if (mode === 'control-listen') {
      server.listen = () => {
        const failure = new Error('/private/loom/control-listen')
        failure.code = 'LOCAL_PATH'
        throw failure
      }
    } else {
      server.once('listening', () => {
        setImmediate(() => {
          const failure = new Error('/private/loom/control-accept')
          failure.code = 'EMFILE'
          server.emit('error', failure)
        })
      })
    }
    return server
  }
}
