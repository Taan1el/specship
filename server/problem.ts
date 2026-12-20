import { STATUS_CODES } from 'node:http'
import type { Request, Response } from 'express'

export const PROBLEM_CONTENT_TYPE = 'application/problem+json'

export type ProblemOptions = {
  /** The stable upper-case code every earlier error body carried, such as SPEC_NOT_FOUND. */
  code: string
  /** The short text for the older `error` field. */
  error: string
  /** What went wrong and how to fix it, safe to show to the caller. Defaults to `error`. */
  detail?: string
  /** Extra fields to keep in the body, such as `issues`. */
  extra?: Record<string, unknown>
  headers?: Record<string, string>
}

/**
 * Sends an RFC 9457 problem response. The body keeps the `code` and `error`
 * fields (and `issues` for validation errors) that the client already reads.
 */
export function sendProblem(req: Request | undefined, res: Response, status: number, options: ProblemOptions): void {
  const body: Record<string, unknown> = {
    type: `urn:specship:problem:${options.code.toLowerCase().replace(/_/g, '-')}`,
    title: STATUS_CODES[status] ?? 'Error',
    status,
    detail: options.detail ?? options.error,
  }
  if (req?.id) body.instance = `urn:specship:request:${req.id}`
  body.code = options.code
  body.error = options.error
  Object.assign(body, options.extra)

  for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value)
  res.status(status)
  res.setHeader('Content-Type', PROBLEM_CONTENT_TYPE)
  res.send(JSON.stringify(body))
}
