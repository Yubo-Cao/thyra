# Thyra shell integration. Original implementation, MIT license.
[[ -o interactive && -n ${HC_TERMINAL_ID-} && -z ${__thyra_loaded-} ]] || return 0
zmodload zsh/datetime 2>/dev/null
# Seed from the clock so seq keeps rising across `exec $SHELL` (same pid).
typeset -g __thyra_loaded=1 __thyra_seq=$(( ${EPOCHSECONDS:-0} * 1000 )) __thyra_recorded=0
typeset -g __thyra_dir=${XDG_RUNTIME_DIR:-/tmp/thyra-$UID}/thyra/shell
typeset -g __thyra_spool=${XDG_STATE_HOME:-$HOME/.local/state}/thyra/shell-history.jsonl
typeset -g __thyra_file=$__thyra_dir/${HC_TERMINAL_ID//[^a-zA-Z0-9_-]/_}.json
[[ -d $__thyra_dir && -f $__thyra_spool ]] || (umask 077; command mkdir -p -- "$__thyra_dir" "${__thyra_spool%/*}"; command chmod 700 "$__thyra_dir"; : >> "$__thyra_spool"; command chmod 600 "$__thyra_spool") 2>/dev/null
__thyra_json() {
    emulate -L zsh
    local s=$1 c escaped
    integer i
    s=${s//\\/\\\\}; s=${s//\"/\\\"}
    if [[ $s == *[$'\x01'-$'\x1f']* ]]; then
      for ((i=1; i<32; i++)); do
        printf -v c '\\x%02x' $i
        printf -v c '%b' "$c"
        printf -v escaped '\\u%04x' $i
        s=${s//"$c"/$escaped}
      done
    fi
    REPLY=\"$s\"
}
# Pre-compute invariant JSON fields once at load time.
__thyra_json "$HC_TERMINAL_ID"; typeset -g __thyra_j_pane=$REPLY
__thyra_json "$ZSH_VERSION"; typeset -g __thyra_j_ver=$REPLY
__thyra_write() {
    emulate -L zsh
    local state=$1 code=$2 cmd=${3-} hist=${HISTFILE-} now paste=false
    if [[ ${__thyra_c_pwd_set-} != 1 || $PWD != "$__thyra_c_pwd" ]]; then
        typeset -g __thyra_c_pwd_set=1 __thyra_c_pwd=$PWD
        __thyra_json "$PWD"; typeset -g __thyra_j_pwd=$REPLY
    fi
    if [[ ${__thyra_c_hist_set-} != 1 || $hist != "$__thyra_c_hist" ]]; then
        typeset -g __thyra_c_hist_set=1 __thyra_c_hist=$hist
        __thyra_json "$hist"; typeset -g __thyra_j_hist=$REPLY
    fi
    if [[ ${__thyra_c_path_set-} != 1 || $PATH != "$__thyra_c_path" ]]; then
        typeset -g __thyra_c_path_set=1 __thyra_c_path=$PATH
        __thyra_json "$PATH"; typeset -g __thyra_j_path=$REPLY
    fi
    if [[ -n $cmd ]]; then
        __thyra_json "$cmd"; cmd=$REPLY
    else
        cmd='""'
    fi
    printf -v now '%.0f' "$((EPOCHREALTIME * 1000))"
    (( ${#zle_bracketed_paste} )) && paste=true
    (umask 077
      printf '{"v":1,"pane":%s,"pid":%s,"shell":"zsh","shell_version":%s,"seq":%s,"state":"%s","cwd":%s,"exit":%s,"histfile":%s,"path":%s,"bracketed_paste":%s,"ts":%s,"command":%s}\n' "$__thyra_j_pane" "$$" "$__thyra_j_ver" "$__thyra_seq" "$state" "$__thyra_j_pwd" "$code" "$__thyra_j_hist" "$__thyra_j_path" "$paste" "$now" "$cmd" > "$__thyra_file.tmp-$$" && command mv -f -- "$__thyra_file.tmp-$$" "$__thyra_file"
      if [[ $state == running && $__thyra_recorded == 1 ]]; then
        printf '{"pane":%s,"pid":%s,"seq":%s,"shell":"zsh","cwd":%s,"command":%s,"start_ts":%s}\n' "$__thyra_j_pane" "$$" "$__thyra_seq" "$__thyra_j_pwd" "$cmd" "$now" >> "$__thyra_spool"
      elif [[ $state == prompt && $__thyra_recorded == 1 ]]; then
        printf '{"pid":%s,"seq":%s,"exit":%s,"end_ts":%s}\n' "$$" "$((__thyra_seq-1))" "$code" "$now" >> "$__thyra_spool"
      fi
    ) 2>/dev/null
}
__thyra_precmd() {
    local code=$?
    ((__thyra_seq+=1))
    __thyra_write prompt "$code"
    __thyra_recorded=0
    # zsh preserves the command status around hooks; nonzero would prevent
    # subsequently registered precmd hooks from running.
    return 0
}
__thyra_preexec() {
    __thyra_recorded=0
    [[ $1 != ' '* && -n ${HISTFILE-} && $HISTSIZE -gt 0 ]] && __thyra_recorded=1
    __thyra_write running 0 "$1"
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __thyra_precmd
add-zsh-hook preexec __thyra_preexec
