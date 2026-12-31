# Step 1 checklist

You need the address of the test page and its token. Use Chrome, headphones, and a real camera and microphone.

## On the Mac, about 65 minutes

1. Open the page, allow the camera and microphone, and paste the token.
2. Pick your camera and microphone. Check that the level moves when you talk.
3. Press **Record** and copy the take number.
4. Clap once, on camera.
5. At minute 30, clap again. Then open Chrome's Task Manager (Window > Task Manager), pick this tab and press **End process**.
6. Reload the page. The log should say it recovered the take.
7. Press **Record**, copy the new take number and clap.
8. After 30 more minutes, clap and press **Stop**.
9. Keep the page open until "Left to upload" says 0.

## Sleep, 3 minutes, optional

Press **Record**, wait 10 seconds and close the lid for a minute. After waking, the log should show an alert within a few seconds. Press **Stop**.

## On a Windows PC

Do the same again. Task Manager is under the three-dot menu > More tools.

## On the Vocaster, 2 minutes

Pick the Vocaster as the microphone, then look for `channelCount` in the log. Record a minute with a different person talking into each microphone.

If you want separate files for each host, also record inputs 5, 6 and 11 in Resolve at the same time.

## Afterwards

Send Claude the take numbers. It downloads and converts the files and measures the sync at each clap. Then you import them into Resolve.
