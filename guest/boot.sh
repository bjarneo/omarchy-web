#!/bin/sh
# Runs inside the tab (aarch64 Alpine on unkernel). Installs Omarchy's terminal
# toolset, applies the host's theme to the tab's terminal, and drops into bash.
set -e

# Packages come from /etc/apk/cache (a host directory) after the first boot.
if ! command -v starship >/dev/null 2>&1; then
  echo "Installing the Omarchy terminal toolset (slow the first time; cached after)..."
  apk add -q --no-progress \
    bash bash-completion coreutils findutils ncurses \
    starship zoxide fzf eza bat ripgrep fd \
    neovim btop fastfetch lazygit git curl less man-pages
fi

mkdir -p /root/.config/btop /etc/omarchy-web
cp /omarchy-web/starship.toml /root/.config/starship.toml
[ -f /root/.config/btop/btop.conf ] || cp /omarchy-web/btop.conf /root/.config/btop/btop.conf
# fzf's key bindings live where Omarchy's init expects them on Arch.
mkdir -p /usr/share/fzf
[ -f /usr/share/doc/fzf/examples/key-bindings.bash ] && cp /usr/share/doc/fzf/examples/key-bindings.bash /usr/share/fzf/

# Theme: turn colors.toml into OSC escape sequences the tab's terminal understands.
c() { sed -n "s/^$1 *= *\"\(#[0-9a-fA-F]*\)\"/\1/p" /omarchy-web/colors.toml; }
{
  printf '\033]10;%s\007\033]11;%s\007\033]12;%s\007' "$(c foreground)" "$(c background)" "$(c bright_foreground)"
  i=0
  for k in background red green yellow blue magenta cyan foreground \
           muted bright_red bright_green bright_yellow bright_blue bright_magenta bright_cyan bright_foreground; do
    printf '\033]4;%d;%s\007' "$i" "$(c "$k")"
    i=$((i + 1))
  done
} > /etc/omarchy-web/palette

if [ ! -f /root/.bashrc ]; then
  cat > /root/.bashrc <<'EOF'
cat /etc/omarchy-web/palette
export OMARCHY_PATH=/usr/share/omarchy
source "$OMARCHY_PATH/default/bash/rc"
alias omarchy-theme='cat /omarchy-web/theme.name'
EOF
fi

if [ "${OMARCHY_WEB_CHECK:-0}" = 1 ]; then
  exec bash -ic 'echo "theme: $(omarchy-theme)"; alias ls cd ff; starship --version | head -1; nvim --version | head -1; btop --version; lazygit --version | cut -c1-60; echo OK' 2>&1
fi

clear
cat /etc/omarchy-web/palette
fastfetch --logo /usr/share/omarchy/logo.txt 2>/dev/null || fastfetch || true
exec bash -i
