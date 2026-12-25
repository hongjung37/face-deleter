@echo off
chcp 65001 >nul
cd /d "%~dp0"
set PORT=8791
set PY=
where py >nul 2>nul && set PY=py
if not defined PY where python >nul 2>nul && set PY=python
if not defined PY (
  echo Python이 필요합니다. https://www.python.org 에서 설치한 뒤 다시 실행해 주세요.
  pause
  exit /b 1
)
echo 얼굴 가림 도우미를 엽니다: http://127.0.0.1:%PORT%/
echo 이 창을 닫으면 도구도 꺼집니다.
start "" /b cmd /c "timeout /t 1 /nobreak >nul & start http://127.0.0.1:%PORT%/"
%PY% -m http.server %PORT% --bind 127.0.0.1 --directory app
pause
