import WebSocketChannel from "./channel.mjs"

/**
 * Error thrown when a request times out.
 */
class RequestTimeoutError extends Error {
	constructor() {
		super("Request timed out")
		this.name = "RequestTimeoutError"
	}
}

/**
 * Error thrown when a request is aborted via AbortSignal.
 */
class RequestAbortedError extends Error {
	constructor(reason) {
		super("Request aborted")
		this.name = "RequestAbortedError"
		this.reason = reason
	}
}

/**
 * Error thrown when an anonymous channel or inbound request ends because the
 * WebSocket disconnected or was replaced using `bind()`.
 */
class DisconnectedError extends Error {
	constructor() {
		super("WebSocket disconnected")
		this.name = "DisconnectedError"
	}
}

/**
 * WebSocketWrapper provides socket.io-like event handling, Promise-based requests,
 * and channels for WebSocket connections with support for request cancellation.
 * @extends WebSocketChannel
 */
class WebSocketWrapper extends WebSocketChannel {
	/**
	 * Creates a new WebSocketWrapper instance.
	 * @param {WebSocket} socket - The native WebSocket instance to wrap
	 * @param {Object} [options] - Configuration options
	 * @param {boolean} [options.server=false] - Set to `true` if this end accepted the WebSocket connection
	 * @param {boolean|Function} [options.debug] - Enable debug logging or provide custom debug function
	 * @param {Function} [options.errorToJSON] - Custom error serialization function
	 * @param {Function} [options.messageEncode] - Encode protocol objects before sending
	 * @param {Function} [options.messageDecode] - Decode inbound message data before routing
	 * @param {number} [options.requestTimeout] - Default timeout in milliseconds for requests
	 */
	constructor(socket, options) {
		// Make `this` a WebSocketChannel
		super()
		// The `_wrapper` for the WebSocketChannel is itself
		this._wrapper = this
		// Populate options
		options = options || {}
		if (typeof options.debug === "function") {
			this._debug = options.debug
		} else if (options.debug === true) {
			this._debug = console.log.bind(console)
		} else {
			this._debug = () => {} // no-op
		}
		if (typeof options.errorToJSON === "function") {
			this._errorToJSON = options.errorToJSON
		} else {
			// Default error serialization.  In Node.js only the message is
			// included to avoid leaking server-side stack traces to clients.
			// In the browser all own properties are serialized so that custom
			// error fields are preserved on the receiving end.
			this._errorToJSON = (err) => {
				if (typeof document === "undefined") {
					return JSON.stringify({ message: err.message })
				} else {
					return JSON.stringify(err, Object.getOwnPropertyNames(err))
				}
			}
		}
		if (options.requestTimeout > 0) {
			this._requestTimeout = Math.floor(Number(options.requestTimeout))
		}
		this._messageEncode =
			typeof options.messageEncode === "function"
				? options.messageEncode
				: JSON.stringify
		this._messageDecode =
			typeof options.messageDecode === "function"
				? options.messageDecode
				: JSON.parse

		// Flag set once the socket is opened
		this._opened = false
		// Array of data to be sent once the connection is opened
		this._pendingSend = []
		/* Session counter, incremented by `_endSession()`. Inbound requests and
			anonymous channels belong to the session in which they were created
			because their IDs mean nothing to the remote end of another one. */
		this._session = 0
		/* Outbound request ID counter for this WebSocket. Clients send odd
			request IDs; servers send even ones. Anonymous channels share the ID
			of the request that opened them, so this ensures that channels
			opened by each end never have the same ID. */
		this._lastRequestId = options.server ? 0 : -1
		/* Map of pending outbound requests; keys are the request ID, values
			are Objects containing the following keys:
			- `resolve` - resolves the request's Promise
			- `reject` - rejects the request's Promise
			- `finalize` - function to be called once to clean up the request
				(i.e. abort listener and timer); accepts an optional anonymous
				channel to transfer request signal before cleaning up
			- `isAnonymous` - `true` if sent on an anonymous channel; only these
				requests are rejected when the session ends
		*/
		this._pendingRequests = new Map()
		/* Map of active inbound requests being processed; keys are the
			remote's request ID, values are AbortController instances that can
			be used to cancel the request processing. */
		this._activeRequests = new Map()
		/* Map of WebSocketChannels (except `this` associated with this
			WebSocket); keys are the channel name. */
		this._channels = new Map()
		/* Map of anonymous (request-scoped) WebSocketChannels; keys are the
			requestor's request ID. Separate from _channels to avoid
			collisions. */
		this._anonymousChannels = new Map()
		// Object containing user-assigned socket data
		this._data = {}
		// Bind this wrapper to the `socket` passed to the constructor
		this._socket = null
		if (socket) {
			this.bind(socket)
		}
	}

	/**
	 * Bind this wrapper to a new WebSocket instance.
	 * @param {WebSocket} socket - The new WebSocket to bind
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	bind(socket) {
		if (
			!socket ||
			typeof socket.send !== "function" ||
			typeof socket.close !== "function"
		) {
			throw new TypeError("socket must be a WebSocket-like object")
		}
		// Clean up any event handlers on `this._socket`
		if (this._socket) {
			const s = this._socket
			s.onopen = s.onmessage = s.onerror = s.onclose = null
			// `onclose` will never fire for the old socket, so end its session
			if (s !== socket) this._endSession()
		}
		// Save the `socket` and add event listeners
		this._socket = socket
		socket.onopen = (event) => {
			this._opened = true
			this._debug("socket: onopen")
			// Send all pending messages in FIFO order. On send failure, keep
			// the failed message and all remaining messages in the queue
			// (preserving order) and re-throw so the caller knows about it.
			let i
			for (i = 0; i < this._pendingSend.length; i++) {
				if (this.isConnected) {
					this._debug("wrapper: Sending pending message:", this._pendingSend[i])
					try {
						this._socket.send(this._pendingSend[i])
					} catch (e) {
						this._pendingSend = this._pendingSend.slice(i)
						throw e
					}
				} else {
					break
				}
			}
			this._pendingSend = this._pendingSend.slice(i)
			this.emit("open", event)
			this.emit("connect", event)
		}
		socket.onmessage = (event) => {
			this._debug("socket: onmessage", event.data)
			this.emit("message", event, event.data)
			this._onMessage(event.data)
		}
		socket.onerror = (event) => {
			this._debug("socket: onerror", event)
			this.emit("error", event)
		}
		socket.onclose = (event) => {
			const opened = this._opened
			this._opened = false
			this._debug("socket: onclose", event)
			// End the session first, so "disconnect" listeners may call `bind()`
			this._endSession()
			this.emit("close", event, opened)
			this.emit("disconnect", event, opened)
		}
		// If the socket is already open, send all pending messages now
		if (this.isConnected) {
			socket.onopen()
		}
		return this
	}

	/* Tear down everything that cannot outlive the current connection: inbound
		requests, anonymous channels, and outbound requests sent on them. Other
		outbound requests are kept; see `abort()`. */
	_endSession() {
		const err = new DisconnectedError()
		this._session++
		for (const [id, pendReq] of this._pendingRequests) {
			if (pendReq.isAnonymous) {
				this._pendingRequests.delete(id)
				pendReq.finalize()
				pendReq.reject(err)
			}
		}
		for (const ac of this._activeRequests.values()) ac.abort(err)
		this._activeRequests.clear()
		// Note: `close()` removes the channel from `_anonymousChannels`
		for (const chan of this._anonymousChannels.values()) chan.close(err)
	}

	/**
	 * Bound WebSocket instance.
	 * @type {WebSocket}
	 */
	get socket() {
		return this._socket
	}

	set socket(socket) {
		this.bind(socket)
	}

	/**
	 * Reject all pending outbound requests and clear the pending send queue.
	 * Useful when tearing down a connection and you want immediate rejection
	 * rather than waiting for timeouts.
	 * @param {Error} [err] - Error to reject pending requests with. Defaults
	 *   to a new `RequestAbortedError` if not provided.
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	abort(err) {
		const rejectErr = err instanceof Error ? err : new RequestAbortedError()
		for (const [, pendReq] of this._pendingRequests) {
			pendReq.finalize() // clean up abort listener and timer
			pendReq.reject(rejectErr)
		}
		this._pendingRequests.clear()
		this._pendingSend = []
		return this
	}

	/**
	 * Get a channel with the specified namespace.
	 * @param {string} namespace - The channel namespace
	 * @returns {WebSocketChannel} The channel instance
	 */
	of(namespace) {
		const chans = this._channels
		if (namespace == null) {
			return this
		}
		if (namespace === "") {
			throw new TypeError("Channel namespace must not be an empty string")
		}
		if (!chans.has(namespace)) {
			chans.set(namespace, new WebSocketChannel(namespace, this))
		}
		return chans.get(namespace)
	}

	/**
	 * Get the count of pending outbound requests.
	 * @returns {number} Number of pending requests
	 */
	get pendingRequestCount() {
		return this._pendingRequests.size
	}

	/**
	 * Get the count of active inbound requests being processed.
	 * @returns {number} Number of active requests
	 */
	get activeRequestCount() {
		return this._activeRequests.size
	}

	/**
	 * True while the underlying socket is in the CONNECTING state.
	 * @type {boolean}
	 */
	get isConnecting() {
		return !!(
			this._socket &&
			this._socket.readyState === this._socket.constructor.CONNECTING
		)
	}

	/**
	 * True when the underlying socket is open and ready to send.
	 * @type {boolean}
	 */
	get isConnected() {
		return !!(
			this._socket && this._socket.readyState === this._socket.constructor.OPEN
		)
	}

	/**
	 * Send raw data over the WebSocket. If the socket is not yet connected the
	 * data is queued and sent once the connection opens.
	 * @param {string} data - Serialized data to send
	 * @param {boolean} [ignoreMaxQueueSize=false] - Bypass the queue size limit
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	send(data, ignoreMaxQueueSize) {
		if (this.isConnected) {
			this._debug("wrapper: Sending message:", data)
			this._socket.send(data)
		} else if (
			ignoreMaxQueueSize ||
			this._pendingSend.length < WebSocketWrapper.MAX_SEND_QUEUE_SIZE
		) {
			this._debug("wrapper: Queuing message:", data)
			this._pendingSend.push(data)
		} else {
			throw new Error("WebSocket is not connected and send queue is full")
		}
		return this
	}

	/**
	 * Close the underlying WebSocket. All arguments are forwarded to
	 * `WebSocket.close()` (e.g. a close code and reason string).
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	disconnect() {
		if (this._socket) {
			this._socket.close.apply(this._socket, arguments)
		}
		return this
	}

	/**
	 * Closes the underlying WebSocket by delegating to {@link disconnect}.
	 * Overrides `WebSocketChannel.close()` so that calling `close()` on the
	 * root wrapper does not accidentally remove channel listeners.
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	close() {
		return this.disconnect.apply(this, arguments)
	}

	// Called whenever the bound Socket receives a message
	_onMessage(msg) {
		const {
			_activeRequests: activeReqs,
			_pendingRequests: pendingReqs,
			_anonymousChannels: anonChans,
		} = this
		try {
			msg = this._messageDecode(msg)
			// If `msg` not decoded or should be explicitly ignored, ignore it
			if (!msg || msg["ws-wrapper"] === false) {
				return
			}
			if (typeof msg.i !== "number") {
				msg.i = -1
			}
			// Normalize h to a number (old clients may send strings)
			if (msg.h != null) {
				msg.h = +msg.h
			}
			/* If `msg` does not have an `a` Array with at least 1 element,
				ignore the message because it is not a valid event/request */
			if (
				msg.a instanceof Array &&
				msg.a.length >= 1 &&
				(msg.c ||
					msg.h ||
					WebSocketChannel.NO_WRAP_EVENTS.indexOf(msg.a[0]) < 0)
			) {
				// Process inbound event/request
				const event = {
					name: msg.a.shift(),
					args: msg.a,
					requestID: msg.i,
					session: this._session,
				}

				// Find the channel
				let channel = this
				if (msg.h != null) {
					channel = anonChans.get(msg.h)
				} else if (msg.c != null) {
					channel = this._channels.get(msg.c)
				}
				if (!channel) {
					if (msg.h != null) {
						// Fail-safe: notify the remote to stop emitting on the
						// closed channel
						const err = new Error(`Anonymous channel '${msg.h}' does not exist`)
						this._sendCancelAnon(msg.h, err)
						if (msg.i > 0) {
							this._sendReject(msg.i, err)
						}
					} else if (msg.i > 0) {
						this._sendReject(
							msg.i,
							new Error(`Channel '${msg.c}' does not exist`)
						)
					}
					this._debug(
						`wrapper: Event '${event.name}' ignored because ${
							msg.h != null
								? `anonymous channel '${msg.h}'`
								: `channel '${msg.c}'`
						} does not exist.`
					)
				} else {
					// Create AbortController for incoming request if the runtime
					// supports it
					if (msg.i > 0 && typeof AbortController === "function") {
						const ac = new AbortController()
						activeReqs.set(msg.i, ac)
						event.requestSignal = ac.signal
					}

					// Process the message through middleware and event handlers
					channel._runMiddleware(event)
				}
			} else if (msg.x !== undefined && msg.h == null) {
				// Process cancellation of an inbound request
				const abortController = activeReqs.get(msg.i)
				if (!abortController) {
					// Inbound request already finished. Ignore this, so that it
					// does not resolve an outbound request with the same ID.
					return
				}
				this._debug("wrapper: Processing cancellation for request", msg.i)
				// Reconstruct the reason from msg.x / msg._
				let reason = msg.x
				if (msg._ && reason) {
					reason = new Error(reason.message)
					for (const key in msg.x) {
						reason[key] = msg.x[key]
					}
				}
				activeReqs.delete(msg.i)
				abortController.abort(reason)
			} else if (msg.x !== undefined && msg.h != null) {
				this._debug(
					"wrapper: Processing anonymous channel abort for channel",
					msg.h
				)
				// Reconstruct the reason from msg.x / msg._
				let reason = msg.x
				if (msg._ && reason) {
					reason = new Error(reason.message)
					for (const key in msg.x) {
						reason[key] = msg.x[key]
					}
				}
				// Close the anonymous channel locally, forwarding the reason so
				// that `closeSignal.reason` reflects the actual abort reason
				const anonChan = anonChans.get(msg.h)
				if (anonChan) anonChan.close(reason)
			} else if (pendingReqs.has(msg.i)) {
				this._debug("wrapper: Processing response for request", msg.i)
				// Process response to prior request
				const pendReq = pendingReqs.get(msg.i)
				pendingReqs.delete(msg.i)
				if (msg.e !== undefined) {
					let err = msg.e
					// `msg._` indicates that `msg.e` is a serialized Error object
					if (msg._ && err) {
						err = new Error(err.message)
						// Copy other properties to Error
						for (const key in msg.e) {
							err[key] = msg.e[key]
						}
					}
					pendReq.finalize()
					pendReq.reject(err)
				} else if (msg.h != null) {
					// Anonymous channel creation response
					const existing = anonChans.get(msg.i)
					if (existing) {
						// Both ends opened a channel with the same ID. The remote
						// might have either one registered, so neither is usable.
						const err = new Error(
							`Anonymous channel ID ${msg.i} is already in use`
						)
						existing.abort(err)
						pendReq.finalize()
						pendReq.reject(err)
						return
					}
					const chan = new WebSocketChannel(String(msg.i), this)
					chan._isAnonymous = true
					// finalize transfers signal/timeout to chan, then cleans up
					pendReq.finalize(chan)
					anonChans.set(msg.i, chan)
					pendReq.resolve(chan)
				} else {
					pendReq.finalize()
					pendReq.resolve(msg.d)
				}
			}
			// else ignore the message because it's not valid or irrelevant
		} catch (ignoreErr) {
			// Non-JSON messages are silently ignored; uncaught exceptions from
			// event handlers may also end up here.
		}
	}

	/* The following methods are called by a WebSocketChannel to send data
		to the Socket. Note: `args` is the `arguments` object from the calling
		method and already contains the event name as its first element. */
	_sendEvent(
		channel,
		_eventName,
		args,
		{ isRequest, signal, requestTimeout, isAnonymous }
	) {
		if (isAnonymous && !this.isConnected) {
			// Never queue: the channel will not exist on the next connection
			throw new Error("Cannot use an anonymous channel while disconnected")
		}
		// Serialize data for sending over the socket
		const data = { a: Array.prototype.slice.call(args) }
		if (channel != null) {
			if (isAnonymous) {
				data.h = +channel // send channel ID as number
			} else {
				data.c = channel
			}
		}
		let request
		if (isRequest) {
			if (signal && signal.aborted) {
				// Signal already aborted, so don't bother sending the request.
				return Promise.reject(new RequestAbortedError(signal.reason))
			}
			/* Unless we send petabytes of data using the same socket,
				we won't worry about `_lastRequestId` getting too big. */
			this._lastRequestId += 2
			data.i = this._lastRequestId
			// Return a Promise to the caller to be resolved later
			request = new Promise((resolve, reject) => {
				const onAbort = () => {
					// Send cancellation message and immediately reject
					this._sendCancel(data.i, signal.reason)
					reject(new RequestAbortedError(signal.reason))
					finalize()
					this._pendingRequests.delete(data.i)
				}
				const onTimeout = () => {
					// Send cancellation message and immediately reject
					this._sendCancel(data.i)
					reject(new RequestTimeoutError())
					finalize()
					this._pendingRequests.delete(data.i)
				}
				// Set up AbortSignal handling if provided
				if (signal) {
					signal.addEventListener("abort", onAbort)
				}
				// Set up timer; use provided timeout or wrapper default
				const timeoutMs =
					requestTimeout !== undefined ? requestTimeout : this._requestTimeout
				const timer = timeoutMs > 0 && setTimeout(onTimeout, timeoutMs)
				const finalize = (anonChan) => {
					// Clean up abort listener and timer
					if (signal) {
						signal.removeEventListener("abort", onAbort)
						// If an anonymous channel is provided, transfer abort
						// signal
						if (anonChan) {
							anonChan._requestSignal = signal
							signal.addEventListener("abort", anonChan._onRequestAbort, {
								once: true,
							})
						}
					}
					clearTimeout(timer)
				}
				this._pendingRequests.set(data.i, {
					resolve,
					reject,
					finalize,
					isAnonymous,
				})
			})
		}
		// Send the message
		this.send(this._messageEncode(data))
		// Return the request, if needed
		return request
	}

	_sendResolve(id, data) {
		// Never queue responses or anonymous channel messages. Their IDs may
		// refer to something else on the next connection.
		if (!this.isConnected) return
		this.send(
			this._messageEncode({
				i: id,
				d: data,
			})
		)
	}

	_sendReject(id, err) {
		if (!this.isConnected) return // never queue; see `_sendResolve`
		if (err == null) {
			// null and undefined can't be reliably round-tripped over JSON
			// (undefined is omitted entirely; null is indistinguishable from
			// absent in some runtimes like Go). Use a default Error instead.
			err = new Error("Error")
		}
		const isError = err instanceof Error
		if (isError) {
			err = JSON.parse(this._errorToJSON(err))
		}
		this.send(
			this._messageEncode({
				i: id,
				e: err,
				_: isError ? 1 : undefined,
			})
		)
	}

	_sendCancel(id, reason) {
		if (reason == null) {
			// No reason provided; send a default RequestAbortedError.
			reason = new RequestAbortedError()
		}
		const isError = reason instanceof Error
		if (isError) {
			reason = JSON.parse(this._errorToJSON(reason))
		}
		this.send(
			this._messageEncode({
				i: id,
				x: reason,
				_: isError ? 1 : undefined,
			}),
			true /* ignore max queue length */
		)
	}

	_sendCancelAnon(chan, reason) {
		if (!this.isConnected) return // never queue; see `_sendResolve`
		if (reason == null) {
			reason = new RequestAbortedError()
		}
		const isError = reason instanceof Error
		if (isError) {
			reason = JSON.parse(this._errorToJSON(reason))
		}
		this.send(
			this._messageEncode({
				h: +chan, // send channel ID as number
				x: reason,
				_: isError ? 1 : undefined,
			})
		)
	}

	/* Open an anonymous channel returned by the handler of an inbound request
		and respond to the request accordingly. */
	_openAnon(requestID, chan) {
		if (chan._wrapper !== this) {
			// `chan` is already closed, so it can never be used. Either the
			// handler closed it before returning it, or the requestor
			// cancelled the request (and ignores this response).
			this._sendReject(requestID, new Error("Anonymous channel was closed"))
			return
		}
		if (this._anonymousChannels.has(requestID)) {
			// Our handler returned a channel for the remote's request, but a
			// channel that we requested is already open with the same ID. This
			// only happens if both ends use the same request IDs. Keep the
			// open channel and reject the new one.
			const err = new Error(
				`Anonymous channel ID ${requestID} is already in use`
			)
			chan.close(err)
			this._sendReject(requestID, err)
			return
		}
		// Register the channel (marks it as "open")
		this._anonymousChannels.set(requestID, chan)
		this._sendResolveAnon(requestID)
	}

	_sendResolveAnon(requestID) {
		if (!this.isConnected) return // never queue; see `_sendResolve`
		this.send(
			this._messageEncode({
				i: requestID,
				h: 1,
			})
		)
	}

	/**
	 * Retrieve user-defined data stored on this wrapper.
	 * @param {string} key
	 * @returns {any}
	 */
	get(key) {
		return this._data[key]
	}

	/**
	 * Store user-defined data on this wrapper.
	 * @param {string} key
	 * @param {any} value
	 * @returns {WebSocketWrapper} This wrapper for chaining
	 */
	set(key, value) {
		this._data[key] = value
		return this
	}
}

/* Maximum number of items in the send queue. If a user tries to send more
	messages than this number while a WebSocket is not connected, errors will
	be thrown. */
WebSocketWrapper.MAX_SEND_QUEUE_SIZE = 10

// Export error classes for user convenience
WebSocketWrapper.RequestTimeoutError = RequestTimeoutError
WebSocketWrapper.RequestAbortedError = RequestAbortedError
WebSocketWrapper.DisconnectedError = DisconnectedError

export default WebSocketWrapper
export { DisconnectedError, RequestAbortedError, RequestTimeoutError }
