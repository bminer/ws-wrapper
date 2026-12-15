import WebSocketWrapper from "./lib/wrapper.mjs"
import "./lib/channel-iterator.mjs"
export { iterableHandler } from "./lib/iterable-handler.mjs"
export {
	DisconnectedError,
	RequestAbortedError,
	RequestTimeoutError,
} from "./lib/wrapper.mjs"

export default WebSocketWrapper
