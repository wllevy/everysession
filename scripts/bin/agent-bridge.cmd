@echo off
if not defined EVERYSESSION_NODE set "EVERYSESSION_NODE=node"
"%EVERYSESSION_NODE%" "%~dp0..\agent-bridge.mjs" %*
