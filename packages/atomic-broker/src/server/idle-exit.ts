export function mayExitIdle(input: {
  connections: number
  requests: number
  queued: number
  inFlight: number
  rechecking: boolean
}) {
  return (
    input.connections === 0 && input.requests === 0 && input.queued === 0 && input.inFlight === 0 && !input.rechecking
  )
}
