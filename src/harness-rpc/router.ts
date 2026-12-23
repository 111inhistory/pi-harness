/**
 * Method dispatch for the Harness RPC endpoint.
 *
 * `TypedMethodHandlers` binds every `RpcMethod` to its contract-inferred
 * `MethodParams<M>` and `MethodResult<M>`. The router validates incoming
 * parameters once with `parseMethodParams` before invoking the typed handler,
 * enforcing both full method coverage and result shapes at compile time with
 * zero per-handler casts.
 */

import {
  isRpcMethod,
  parseMethodParams,
  type MethodParams,
  type MethodResult,
} from './contract.ts';
import { HARNESS_RPC_PROTOCOL_VERSION, RPC_ERROR, RPC_METHODS, type RpcMethod } from './protocol.ts';
import type { RpcConnection, RpcHandler } from './transport.ts';
import { RpcRequestError } from './error.ts';
import type { ToolPort } from './ports/tool-info.ts';
import type { ApplicationPort } from './ports/application.ts';
import type { MainPort } from './ports/main.ts';
import type { SubagentPort } from './ports/subagent.ts';
import type { HistoryPort } from './ports/history.ts';
import type { StreamPort } from './ports/stream.ts';

export interface RouterDeps {
  readonly sessionId: string;
  readonly tool: ToolPort;
  readonly subagent: SubagentPort;
  readonly history: HistoryPort;
  readonly stream: StreamPort;
  readonly application?: ApplicationPort;
}

export type TypedMethodHandlers = {
  readonly [M in RpcMethod]: (
    params: MethodParams<M>,
    connection: RpcConnection,
  ) => MethodResult<M> | Promise<MethodResult<M>>;
};

function dispatchMethod<M extends RpcMethod>(
  handlers: TypedMethodHandlers,
  method: M,
  rawParams: unknown,
  connection: RpcConnection,
): MethodResult<M> | Promise<MethodResult<M>> {
  const params = parseMethodParams(method, rawParams);
  return handlers[method](params, connection);
}

export function createTypedRouter(handlers: TypedMethodHandlers): RpcHandler {
  return async (request, connection) => {
    if (!isRpcMethod(request.method)) {
      throw new RpcRequestError(RPC_ERROR.methodNotFound, `Unknown method "${request.method}".`);
    }
    return dispatchMethod(handlers, request.method, request.params, connection);
  };
}

export function createRouter(deps: RouterDeps, main?: MainPort): RpcHandler {
  const mainControls = () => {
    if (main === undefined) throw new RpcRequestError(RPC_ERROR.unavailable, 'Main controls are not installed on this host.');
    return main;
  };
  const application = () => {
    if (deps.application === undefined) throw new RpcRequestError(RPC_ERROR.unavailable, 'Session operations are not installed on this host.');
    return deps.application;
  };
  return createTypedRouter({
    [RPC_METHODS.info]: () => ({
      protocolVersion: HARNESS_RPC_PROTOCOL_VERSION,
      sessionId: deps.sessionId,
      pid: process.pid,
    }),

    [RPC_METHODS.toolsCatalog]: (params) => deps.tool.catalog(params),
    [RPC_METHODS.toolsDetail]: (params) => deps.tool.detail(params),
    [RPC_METHODS.toolsBaseAdd]: (params) => deps.tool.baseAdd(params),
    [RPC_METHODS.toolsBaseRemove]: (params) => deps.tool.baseRemove(params),
    [RPC_METHODS.toolsBaseList]: () => deps.tool.baseList(),
    [RPC_METHODS.toolsActivate]: (params) => deps.tool.activate(params),
    [RPC_METHODS.toolsDeactivate]: (params) => deps.tool.deactivate(params),
    [RPC_METHODS.toolsBlacklistAdd]: (params) => deps.tool.blacklistAdd(params),
    [RPC_METHODS.toolsBlacklistRemove]: (params) => deps.tool.blacklistRemove(params),
    [RPC_METHODS.toolsBlacklistList]: () => deps.tool.blacklistList(),

    [RPC_METHODS.agentsTree]: () => deps.subagent.tree(),
    [RPC_METHODS.jobsList]: (params) => deps.subagent.jobs(params),
    [RPC_METHODS.jobsGet]: (params) => deps.subagent.job(params),
    [RPC_METHODS.jobsResult]: (params) => deps.subagent.result(params),
    [RPC_METHODS.subagentCreate]: (params) => deps.subagent.create(params),
    [RPC_METHODS.subagentSignal]: (params) => deps.subagent.signal(params),
    [RPC_METHODS.messageSend]: (params) => deps.subagent.send(params),

    [RPC_METHODS.historyRead]: (params) => deps.history.read(params),

    [RPC_METHODS.streamSubscribe]: (params, connection) => deps.stream.subscribe(params, connection),
    [RPC_METHODS.streamUnsubscribe]: (params, connection) => ({ removed: connection.removeSubscription(params.subscription) }),
    [RPC_METHODS.presetsCatalog]: () => application().presetsCatalog(),
    [RPC_METHODS.presetsCurrent]: () => application().presetsCurrent(),
    [RPC_METHODS.hooksCurrent]: () => application().hooksCurrent(),
    [RPC_METHODS.shellJobsSubscribe]: (params, connection) => application().shellJobsSubscribe(params, connection),
    [RPC_METHODS.hooksMute]: params => application().hooksMute(params),
    [RPC_METHODS.hooksUnmute]: params => application().hooksUnmute(params),
    [RPC_METHODS.hooksReset]: () => application().hooksReset(),
    [RPC_METHODS.configReload]: () => application().configReload(),
    [RPC_METHODS.presetsApply]: params => application().presetsApply(params),
    [RPC_METHODS.presetsClear]: () => application().presetsClear(),
    [RPC_METHODS.approvalsList]: () => application().approvalsList(),
    [RPC_METHODS.approvalsModeGet]: () => application().approvalsModeGet(),
    [RPC_METHODS.approvalsModeSet]: params => application().approvalsModeSet(params),
    [RPC_METHODS.approvalsGet]: params => application().approvalsGet(params),
    [RPC_METHODS.approvalsRespond]: params => application().approvalsRespond(params),
    [RPC_METHODS.approvalsSubscribe]: (_params, connection) => application().approvalsSubscribe(connection),
    [RPC_METHODS.sessionsList]: () => application().sessionsList(),
    [RPC_METHODS.sessionsConnect]: params => application().sessionsConnect(params),
    [RPC_METHODS.mainState]: () => mainControls().state(),
    [RPC_METHODS.mainInput]: params => mainControls().input(params),
    [RPC_METHODS.mainInterrupt]: () => mainControls().interrupt(),
    [RPC_METHODS.mainCompact]: params => mainControls().compact(params),
    [RPC_METHODS.mainNavigate]: params => mainControls().navigate(params),
    [RPC_METHODS.mainReload]: () => mainControls().reload(),
    [RPC_METHODS.mainNew]: params => mainControls().newSession(params),
    [RPC_METHODS.mainSwitch]: params => mainControls().switchSession(params),
    [RPC_METHODS.mainFork]: params => mainControls().fork(params),
    [RPC_METHODS.mainSubscribe]: (_params, connection) => mainControls().subscribe(connection),
  });
}
