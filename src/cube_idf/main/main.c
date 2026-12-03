// main.c - entry point (was main.py). Keep this file tiny: the application
// lives in cube_app.c.
//
// Build and flash:  idf.py set-target esp32c3 build flash monitor

#include "cube_app.h"

void app_main(void)
{
    cube_app_main();
}
