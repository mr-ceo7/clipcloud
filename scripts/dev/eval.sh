#!/usr/bin/env bash
# Evaluate JS inside the nested shell (needs its env sourced). Prints the result.
gdbus call --session --dest org.gnome.Shell --object-path /org/gnome/Shell --method org.gnome.Shell.Eval "$1"
