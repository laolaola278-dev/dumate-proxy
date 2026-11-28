@echo off
cd /d %~dp0
node bin\dumate-proxy.mjs serve %*
