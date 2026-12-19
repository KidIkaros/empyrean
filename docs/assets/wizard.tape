# empyrean wizard — bare machine to first words, the real arc.
# regenerate: vhs docs/assets/wizard.tape (needs ttyd; measurement hits the live fleet)
# then trim the static tail: gifsicle -O3 wizard.gif '#0-329' -o wizard.gif
# NOTE: entrypoint is src/index.ts — src/cli.ts is the command library, not a runner.
Output docs/assets/wizard.gif
Set FontSize 14
Set Width 1200
Set Height 720
Set PlaybackSpeed 3.5
Set Padding 12
Type "cd ~/.gemini/antigravity/scratch/empyrean/tui"
Enter
Sleep 1s
Type "HOME=/tmp/wizrec node src/index.ts init --yes"
Enter
Sleep 75s
