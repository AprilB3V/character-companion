# Copy to local.ps1 (gitignored) and adjust; start.ps1 dot-sources it before resolving defaults.
# Every value can also be set as a normal environment variable instead.

# CharacterLife data folder: holds .env.video.local (model credentials) and data/jingjing-video/characterlife.db.
# $env:CHARACTERLIFE_DIR = 'D:\path\to\CharacterLife'

# Optional QQ memory import for desktop Jingjing during source development.
# For an installed launcher, set these keys in %CHARACTER_COMPANION_HOME%\config\.env.video.local (see docs/memory-bridge.md).
# $env:JINGJING_MEMORY_BRIDGE_URL = 'http://127.0.0.1:8788'  # Running QQ console, not the desktop console.
# $env:JINGJING_MEMORY_BRIDGE_TOKEN = '<QQ console token>'  # From QQ Core data/console-token.txt or CHARACTERLIFE_CONSOLE_TOKEN.
# $env:JINGJING_MEMORY_BRIDGE_TOKEN_FILE = 'C:\QQ Core\data\console-token.txt'  # Read on each sync when no direct token is set.
# $env:JINGJING_MEMORY_BRIDGE_QQ = '123456789'
# $env:JINGJING_MEMORY_BRIDGE_INTERVAL_MIN = '10'  # Use 0 to sync only at startup.

# Video cohost checkout; defaults to the vendor/CharacterLife-VideoCohost submodule.
# $env:JINGJING_COHOST_DIR = 'D:\path\to\CharacterLife-VideoCohost'

# Python environment with the speech dependencies from requirements-speech.txt, and the SenseVoice model folder.
# $env:JINGJING_ASR_PYTHON = 'D:\path\to\venv\Scripts\python.exe'
# $env:JINGJING_ASR_MODEL_DIR = 'D:\path\to\sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'

# pythonw.exe with pywebview, only for the legacy window (-LegacyWindow).
# $env:JINGJING_WINDOW_PYTHON = 'D:\path\to\pythonw.exe'

# Game reader output, when Probably Stolen is not in the default Steam library.
# $env:JINGJING_GAME_STATE_PATH = 'D:\SteamLibrary\steamapps\common\Probably Stolen\Mods\JingjingWorldBridge\state.json'
