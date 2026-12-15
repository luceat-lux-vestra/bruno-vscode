import React from 'react';
/**
 * Filesystem utilities for the renderer process
 * These functions communicate with the main process via IPC
 */

/**
 * Check if a file exists
 * @param {string} filePath - The file path to check
 * @returns {Promise<boolean>} - True if file exists, false otherwise
 */
export const existsSync = async (filePath: any) => {
  return await window.ipcRenderer.invoke('renderer:exists-sync', filePath);
};

export const browseDirectory = async (pathname: any) => {
  return await window.ipcRenderer.invoke('renderer:browse-directory', pathname);
};

/**
 * Check if a path is a directory
 * @param {string} dirPath - The directory path to check
 * @returns {Promise<boolean>} - True if path is a directory, false otherwise
 */
export const isDirectory = async (dirPath: any) => {
  return await window.ipcRenderer.invoke('renderer:is-directory', dirPath);
};
