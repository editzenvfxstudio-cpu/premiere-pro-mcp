#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
SOURCE_EXT="${PROJECT_ROOT}/cep-extension"
CEP_EXTENSIONS_DIR="${HOME}/Library/Application Support/Adobe/CEP/extensions"
TARGET_EXT="${CEP_EXTENSIONS_DIR}/com.antigravity.premiere.mcp"

if [[ ! -d "${SOURCE_EXT}" ]]; then
  echo "Error: CEP extension directory not found at ${SOURCE_EXT}" >&2
  exit 1
fi

echo "Enabling Adobe CEP PlayerDebugMode (CSXS.9 - CSXS.16)..."
for ver in $(seq 9 16); do
  defaults write "com.adobe.CSXS.${ver}" PlayerDebugMode 1
done

mkdir -p "${CEP_EXTENSIONS_DIR}"

if [[ -L "${TARGET_EXT}" || -d "${TARGET_EXT}" ]]; then
  echo "Removing existing extension at ${TARGET_EXT}..."
  rm -rf "${TARGET_EXT}"
fi

ln -s "${SOURCE_EXT}" "${TARGET_EXT}"
echo "Symlinked: ${TARGET_EXT} -> ${SOURCE_EXT}"

echo ""
echo "Installation complete!"
echo "Next steps:"
echo "  1. Ensure Node.js 20+ dependencies are installed: cd \"${PROJECT_ROOT}/mcp-server\" && npm install"
echo "  2. Add the MCP server to ~/.gemini/config/mcp_config.json (see README.md)."
echo "  3. Restart Adobe Premiere Pro and open Window > Extensions > Antigravity Premiere Bridge."
