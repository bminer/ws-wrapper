import { strict as assert } from "assert"
import test from "node:test"
import WebSocketWrapper, { iterableHandler } from "../index.mjs"

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))

/** Create two connected sockets; messages are delivered asynchronously. */
function makeSocketPair() {
	const make = () => ({
		constructor: { CONNECTING: 0, OPEN: 1 },
		readyState: 1,
		peer: null,
		sent: [],
		send(msg) {
			this.sent.push(JSON.parse(msg))
			const { peer } = this
			setTimeout(() => peer?.onmessage?.({ data: msg }), 1)
		},
		close() {},
	})
	const a = make()
	const b = make()
	a.peer = b
	b.peer = a
	return [a, b]
}

/** Drop the connection: both ends see a "close" event. */
function drop(...sockets) {
	for (const socket of sockets) {
		socket.readyState = 3 // CLOSED
		socket.peer = null
	}
	for (const socket of sockets) socket.onclose?.({})
}

function openChannel() {
	return this.channel()
}

// ---------------------------------------------------------------------------
// Disconnecting and re-binding
// ---------------------------------------------------------------------------

test("disconnect closes anonymous channels on both ends", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	let handlerChan
	server.on("sub", function () {
		return (handlerChan = this.channel())
	})
	const chan = await client.request("sub")
	let closedBeforeEvent
	client.on("disconnect", () => {
		closedBeforeEvent = chan.closeSignal.aborted
	})
	drop(a, b)
	assert.equal(closedBeforeEvent, true)
	for (const c of [chan, handlerChan]) {
		assert.equal(c.closeSignal.aborted, true)
		assert.equal(c.closeSignal.reason.name, "DisconnectedError")
		assert.throws(() => c.emit("x"), /closed/)
	}
	assert.equal(client._anonymousChannels.size, 0)
	assert.equal(server._anonymousChannels.size, 0)
})

test("disconnect makes a stream consumer throw instead of hanging", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	server.on(
		"stream",
		iterableHandler(async function* () {
			yield 1
			await new Promise(() => {})
		})
	)
	const iter = (await client.request("stream"))[Symbol.asyncIterator]()
	assert.equal((await iter.next()).value, 1)
	const next = iter.next()
	drop(a, b)
	await assert.rejects(
		Promise.race([next, tick(50).then(() => "hung")]),
		/closed before iteration completed/
	)
})

test("disconnect aborts this.signal and channels that are not open yet", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	let signal, early, late
	server.on("slow", async function () {
		signal = this.signal
		early = this.channel()
		await tick(20)
		return early
	})
	server.on("slower", async function () {
		await tick(20)
		return (late = this.channel())
	})
	client.request("slow").catch(() => {})
	client.request("slower").catch(() => {})
	await tick(5)
	assert.equal(server.activeRequestCount, 2)
	drop(a, b)
	assert.equal(server.activeRequestCount, 0)
	assert.equal(signal.aborted, true)
	assert.equal(signal.reason.name, "DisconnectedError")
	await tick(30)
	for (const c of [early, late]) {
		assert.equal(c.closeSignal.aborted, true)
		assert.equal(c.closeSignal.reason.name, "DisconnectedError")
	}
	assert.equal(server._anonymousChannels.size, 0)
})

test("bind() to a new socket closes anonymous channels", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	server.on("sub", openChannel)
	const chan = await client.request("sub")
	client.bind(a) // same socket; nothing to tear down
	assert.equal(chan.closeSignal.aborted, false)
	client.bind(makeSocketPair()[0])
	assert.equal(chan.closeSignal.reason.name, "DisconnectedError")
})

test("close listeners may close other channels and call bind()", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	server.on("sub", openChannel)
	const chans = []
	for (let n = 0; n < 4; n++) chans.push(await client.request("sub"))
	let closed = 0
	const [a2] = makeSocketPair()
	for (const chan of chans) {
		chan.closeSignal.addEventListener("abort", () => {
			closed++
			for (const other of chans) other.close()
			client.bind(a2)
		})
	}
	drop(a, b)
	assert.equal(closed, 4)
	assert.equal(client._anonymousChannels.size, 0)
	assert.equal(client.socket, a2)
})

for (const finishes of ["while disconnected", "after bind()"]) {
	for (const outcome of ["resolve", "reject"]) {
		test(`handler that ${outcome}s ${finishes} does not answer the next connection's request`, async () => {
			const [a, b] = makeSocketPair()
			const client = new WebSocketWrapper(a)
			const oldServer = new WebSocketWrapper(b)
			let calls = 0
			let finish
			client.on("whoami", () => {
				if (calls++ > 0) return tick(30).then(() => "fresh")
				return new Promise((resolve, reject) => {
					finish = () =>
						outcome === "resolve" ? resolve("stale") : reject("stale")
				})
			})
			oldServer.request("whoami").catch(() => {})
			await tick()
			drop(a, b)
			if (finishes === "while disconnected") {
				finish()
				await tick()
			}
			const [a2, b2] = makeSocketPair()
			const newServer = new WebSocketWrapper(b2)
			const p = newServer.request("whoami")
			client.bind(a2)
			await tick()
			assert.equal(client.activeRequestCount, 1)
			if (finishes === "after bind()") finish()
			await tick(5)
			assert.equal(client.activeRequestCount, 1)
			assert.equal(await p, "fresh")
		})
	}
}

test("handler that calls bind() does not respond on the new connection", async () => {
	for (const returnsChannel of [false, true]) {
		const [a, b] = makeSocketPair()
		const client = new WebSocketWrapper(a)
		const [a2] = makeSocketPair()
		client.on("reconnect", function () {
			const chan = this.channel()
			client.bind(a2)
			return returnsChannel ? chan : "stale"
		})
		new WebSocketWrapper(b).request("reconnect").catch(() => {})
		await tick()
		assert.equal(client.socket, a2)
		assert.deepEqual(a2.sent, [])
		assert.equal(client._anonymousChannels.size, 0)
	}
})

test("middleware that finishes after a disconnect does not answer the next connection", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	new WebSocketWrapper(b).request("x").catch(() => {})
	let next
	client.use((name, args, n) => {
		next = n
	})
	await tick()
	drop(a, b)
	const [a2] = makeSocketPair()
	client.bind(a2)
	next(new Error("denied"))
	assert.deepEqual(a2.sent, [])
})

test("middleware may finish after its anonymous channel was closed", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	let handlerChan, next
	server.on("sub", function () {
		handlerChan = this.channel()
		handlerChan.use((name, args, n) => {
			next = n
		})
		return handlerChan
	})
	const chan = await client.request("sub")
	chan.request("req").catch(() => {})
	await tick()
	assert.equal(server.activeRequestCount, 1)
	drop(a, b)
	assert.equal(handlerChan.closeSignal.aborted, true)
	// Reconnect, so that a response could be sent
	const [b2] = makeSocketPair()
	server.bind(b2)
	b.sent.length = 0
	assert.doesNotThrow(() => next())
	assert.deepEqual(b.sent, [])
	assert.deepEqual(b2.sent, [])
})

test("messages tied to a closing connection are not queued for the next one", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	let finish
	client.on("slow", () => new Promise((resolve) => (finish = resolve)))
	server.on("sub", openChannel)
	const chan = await client.request("sub")
	server.request("slow").catch(() => {})
	await tick()
	a.readyState = 2 // CLOSING; "close" event has not fired yet
	finish("stale")
	await tick()
	assert.throws(() => chan.emit("x"), /closed|disconnected/)
	assert.throws(() => chan.request("x"), /closed|disconnected/)
	chan.abort()
	client.emit("plain", 1) // regular events are still queued
	assert.deepEqual(client._pendingSend.map(JSON.parse), [{ a: ["plain", 1] }])
})

test("disconnect rejects requests sent on anonymous channels only", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	server.on("slow", () => new Promise(() => {}))
	server.on("sub", function () {
		return this.channel().on("slow", () => new Promise(() => {}))
	})
	const chan = await client.request("sub")
	// Two requests are now pending: one on the channel, and an ordinary one
	const onChannel = chan.request("slow")
	const ordinary = client.request("slow")
	assert.equal(client.pendingRequestCount, 2)
	drop(a, b)
	await assert.rejects(onChannel, { name: "DisconnectedError" })
	// The ordinary request is still pending; only `abort()` rejects it
	assert.equal(client.pendingRequestCount, 1)
	client.abort()
	await assert.rejects(ordinary, { name: "RequestAbortedError" })
	assert.equal(client.pendingRequestCount, 0)
})

test("exports DisconnectedError", async () => {
	const { DisconnectedError } = await import("../index.mjs")
	assert.ok(DisconnectedError.prototype instanceof Error)
	assert.equal(WebSocketWrapper.DisconnectedError, DisconnectedError)
})

// ---------------------------------------------------------------------------
// Channels closed before they are opened
// ---------------------------------------------------------------------------

test("channel closed by its handler is not opened", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	server.on("sub", function () {
		const chan = this.channel()
		chan.close()
		return chan
	})
	await assert.rejects(client.request("sub"), /closed/)
	assert.equal(server._anonymousChannels.size, 0)
	assert.equal(client._anonymousChannels.size, 0)
})

test("channel of a cancelled request is not opened", async () => {
	const [a, b] = makeSocketPair()
	const client = new WebSocketWrapper(a)
	const server = new WebSocketWrapper(b)
	for (const when of ["before", "after"]) {
		server.on(when, async function () {
			// Create the channel either before or after the request is cancelled.
			// Note: calling `this.channel()` again returns the same channel.
			if (when === "before") this.channel()
			await tick(15)
			return this.channel()
		})
		const ac = new AbortController()
		const p = client.signal(ac.signal).request(when)
		await tick(5)
		ac.abort()
		await assert.rejects(p, { name: "RequestAbortedError" })
		await tick(25)
		assert.equal(server._anonymousChannels.size, 0, when)
	}
})

// ---------------------------------------------------------------------------
// Channel ID collisions (a peer that does not follow the odd/even rule)
// ---------------------------------------------------------------------------

test("handler rejects the request if the channel ID is in use", async () => {
	const [a, b] = makeSocketPair()
	const one = new WebSocketWrapper(a)
	const two = new WebSocketWrapper(b)
	let rejected
	two.on("sub", openChannel)
	one.on("sub", function () {
		return (rejected = this.channel())
	})
	const chan = await one.request("sub")
	await assert.rejects(two.request("sub"), /channel ID 1 is already in use/)
	assert.equal(rejected.closeSignal.aborted, true)
	// The first channel is unharmed and still works in both directions
	const handlerChan = two._anonymousChannels.get(1)
	const received = { requestor: [], handler: [] }
	chan.on("evt", (v) => received.requestor.push(v))
	handlerChan.on("evt", (v) => received.handler.push(v))
	chan.emit("evt", "to handler")
	handlerChan.emit("evt", "to requestor")
	await tick()
	assert.deepEqual(received, {
		requestor: ["to requestor"],
		handler: ["to handler"],
	})
})

test("crossed creation responses with the same ID fail on both ends", async () => {
	const [a, b] = makeSocketPair()
	const one = new WebSocketWrapper(a)
	const two = new WebSocketWrapper(b)
	const handlerChans = []
	for (const w of [one, two]) {
		w.on("sub", function () {
			const chan = this.channel()
			handlerChans.push(chan)
			return chan
		})
	}
	const results = await Promise.allSettled([
		one.request("sub"),
		two.request("sub"),
	])
	await tick()
	for (const { status, reason } of results) {
		assert.equal(status, "rejected")
		assert.match(reason.message, /channel ID 1 is already in use/)
	}
	assert.equal(handlerChans.length, 2)
	for (const c of handlerChans) assert.equal(c.closeSignal.aborted, true)
	assert.equal(one._anonymousChannels.size, 0)
	assert.equal(two._anonymousChannels.size, 0)
	assert.equal(one.pendingRequestCount, 0)
})

// ---------------------------------------------------------------------------
// Disjoint request IDs (issue #25)
// ---------------------------------------------------------------------------

test("client request IDs are odd; server request IDs are even", () => {
	for (const [options, expected] of [
		[undefined, [1, 3, 5]],
		[{ server: false }, [1, 3, 5]],
		[{ server: true }, [2, 4, 6]],
	]) {
		const [a] = makeSocketPair()
		const wrapper = new WebSocketWrapper(a, options)
		for (let n = 0; n < 3; n++) wrapper.request("x").catch(() => {})
		assert.deepEqual(
			a.sent.map((msg) => msg.i),
			expected
		)
	}
})

test("request IDs keep counting across bind()", () => {
	const [a] = makeSocketPair()
	const [a2] = makeSocketPair()
	const wrapper = new WebSocketWrapper(a, { server: true })
	wrapper.request("x").catch(() => {})
	wrapper.bind(a2)
	wrapper.request("x").catch(() => {})
	assert.equal(a2.sent[0].i, 4)
})

for (const crossed of [false, true]) {
	test(`channels opened by both ends stay separate (${crossed ? "crossed" : "sequential"})`, async () => {
		const [a, b] = makeSocketPair()
		const client = new WebSocketWrapper(a)
		const server = new WebSocketWrapper(b, { server: true })
		// The client requests channel 1, and the server requests channel 2. Each
		// has two ends: one for its requestor, and one for its handler.
		const chan1 = {}
		const chan2 = {}
		server.on("sub", function () {
			return (chan1.handler = this.channel())
		})
		client.on("sub", function () {
			return (chan2.handler = this.channel())
		})
		const request1 = client.request("sub")
		if (!crossed) await request1
		const request2 = server.request("sub")
		chan1.requestor = await request1
		chan2.requestor = await request2
		assert.equal(chan1.requestor.name, "1")
		assert.equal(chan2.requestor.name, "2")

		// Send one message from each end; it must only reach the opposite end
		const received = {
			chan1: { requestor: [], handler: [] },
			chan2: { requestor: [], handler: [] },
		}
		for (const [name, chan] of Object.entries({ chan1, chan2 })) {
			for (const end of ["requestor", "handler"]) {
				chan[end].on("evt", (v) => received[name][end].push(v))
			}
		}
		chan1.requestor.emit("evt", "to chan1 handler")
		chan1.handler.emit("evt", "to chan1 requestor")
		chan2.requestor.emit("evt", "to chan2 handler")
		chan2.handler.emit("evt", "to chan2 requestor")
		await tick()
		assert.deepEqual(received, {
			chan1: {
				requestor: ["to chan1 requestor"],
				handler: ["to chan1 handler"],
			},
			chan2: {
				requestor: ["to chan2 requestor"],
				handler: ["to chan2 handler"],
			},
		})

		// Closing channel 1 leaves channel 2 open
		chan1.requestor.abort()
		await tick()
		assert.equal(chan1.handler.closeSignal.aborted, true)
		assert.equal(chan2.requestor.closeSignal.aborted, false)
		assert.equal(chan2.handler.closeSignal.aborted, false)
	})
}
