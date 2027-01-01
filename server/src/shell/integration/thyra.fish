# Thyra shell integration. Original implementation, MIT license.
status is-interactive; or return
set -q HC_TERMINAL_ID; or return
test -n "$HC_TERMINAL_ID"; or return
set -q __thyra_loaded; and return
set -g __thyra_loaded 1
# Seed from the clock so seq keeps rising across `exec fish` (same pid).
set -g __thyra_seq (command date +%s)000
set -g __thyra_recorded 0
set -l runtime
if set -q XDG_RUNTIME_DIR; and test -n "$XDG_RUNTIME_DIR"
    set runtime $XDG_RUNTIME_DIR
else
    set runtime /tmp/thyra-(command id -u)
end
set -l state $HOME/.local/state
if set -q XDG_STATE_HOME; and test -n "$XDG_STATE_HOME"
    set state $XDG_STATE_HOME
end
set -g __thyra_dir $runtime/thyra/shell
set -g __thyra_spool $state/thyra/shell-history.jsonl
set -g __thyra_file $__thyra_dir/(string replace -ar '[^a-zA-Z0-9_-]' _ -- $HC_TERMINAL_ID).json
if not test -d $__thyra_dir; or not test -f $__thyra_spool
    begin
        set -l old_umask (umask)
        umask 077
        command mkdir -p -- $__thyra_dir $state/thyra
        command chmod 700 $__thyra_dir
        printf '' >> $__thyra_spool
        command chmod 600 $__thyra_spool
        umask $old_umask
    end 2>/dev/null
end
function __thyra_json
    set -l s "$argv[1]"
    if not string match -rq '["\\\\\x01-\x1f]' -- "$s"
        printf '"%s"' "$s"
        return
    end
    # A sentinel prevents command substitution from trimming input newlines.
    set -l value (string replace -a '\\' '\\\\' -- "$s"x | string collect)
    set value (string replace -a '"' '\\"' -- "$value" | string collect)
    if string match -rq '[\x01-\x1f]' -- "$value"
        if not set -q __thyra_ctrl_chars
            set -g __thyra_ctrl_chars
            set -g __thyra_ctrl_escapes
            for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31
                set -a __thyra_ctrl_chars (printf '%b' (printf '\\\\x%02x' $i) | string collect -N -a)
                set -a __thyra_ctrl_escapes (printf '\\\\u%04x' $i)
            end
        end
        for idx in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31
            set value (string replace -a -- "$__thyra_ctrl_chars[$idx]" "$__thyra_ctrl_escapes[$idx]" "$value" | string collect)
        end
    end
    # No newlines remain, and `string collect -a` would turn "" into two args.
    printf '"%s"' (string replace -r 'x$' '' -- "$value")
end
# Pre-compute invariant JSON fields once at load time.
set -g __thyra_j_pane (__thyra_json "$HC_TERMINAL_ID")
set -g __thyra_j_ver (__thyra_json "$version")
function __thyra_write
    set -l phase $argv[1]
    set -l code $argv[2]
    set -l cmd "$argv[3]"
    set -l now (command date +%s)000
    set -l hist $HOME/.local/share/fish/fish_history
    set -q XDG_DATA_HOME; and set hist $XDG_DATA_HOME/fish/fish_history
    set -q fish_history; and set hist (path dirname $hist)/{$fish_history}_history
    if not set -q __thyra_c_pwd; or test "$PWD" != "$__thyra_c_pwd"
        set -g __thyra_c_pwd "$PWD"
        set -g __thyra_j_pwd (__thyra_json "$PWD")
    end
    if not set -q __thyra_c_hist; or test "$hist" != "$__thyra_c_hist"
        set -g __thyra_c_hist "$hist"
        set -g __thyra_j_hist (__thyra_json "$hist")
    end
    set -l joined_path (string join : $PATH)
    if not set -q __thyra_c_path; or test "$joined_path" != "$__thyra_c_path"
        set -g __thyra_c_path "$joined_path"
        set -g __thyra_j_path (__thyra_json "$joined_path")
    end
    set -l j_cmd '""'
    if test -n "$cmd"
        set j_cmd (__thyra_json "$cmd")
    end
    set -l old_umask (umask)
    umask 077
    # Spool first, so a reader that sees the new state also sees its history.
    if test $phase = running; and test $__thyra_recorded = 1
        printf '{"pane":%s,"pid":%s,"seq":%s,"shell":"fish","cwd":%s,"command":%s,"start_ts":%s}\n' "$__thyra_j_pane" $fish_pid $__thyra_seq "$__thyra_j_pwd" "$j_cmd" $now >> $__thyra_spool
    else if test $phase = prompt; and test $__thyra_recorded = 1
        printf '{"pid":%s,"seq":%s,"exit":%s,"end_ts":%s}\n' $fish_pid (math --scale=0 $__thyra_seq - 1) $code $now >> $__thyra_spool
    end
    printf '{"v":1,"pane":%s,"pid":%s,"shell":"fish","shell_version":%s,"seq":%s,"state":"%s","cwd":%s,"exit":%s,"histfile":%s,"path":%s,"bracketed_paste":true,"ts":%s,"command":%s}\n' "$__thyra_j_pane" $fish_pid "$__thyra_j_ver" $__thyra_seq $phase "$__thyra_j_pwd" $code "$__thyra_j_hist" "$__thyra_j_path" $now "$j_cmd" > $__thyra_file.tmp-$fish_pid
    and command mv -f -- $__thyra_file.tmp-$fish_pid $__thyra_file
    umask $old_umask
end
function __thyra_prompt --on-event fish_prompt
    set -l code $status
    set -g __thyra_seq (math --scale=0 $__thyra_seq + 1)
    __thyra_write prompt $code '' 2>/dev/null
    set -g __thyra_recorded 0
    return $code
end
function __thyra_preexec --on-event fish_preexec
    set -g __thyra_recorded 0
    if not string match -q ' *' -- "$argv[1]"
        if not set -q fish_history; or test -n "$fish_history"
            set -g __thyra_recorded 1
        end
    end
    __thyra_write running 0 "$argv[1]" 2>/dev/null
end
