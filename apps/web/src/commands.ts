import type { ViewerCommand, ViewerController } from '@webviewer/core';

export function dispatchCommand(viewer: ViewerController, command: ViewerCommand): void {
  const commandId = command.commandId ?? crypto.randomUUID();
  viewer.dispatch({ ...command, commandId } as ViewerCommand);
}
